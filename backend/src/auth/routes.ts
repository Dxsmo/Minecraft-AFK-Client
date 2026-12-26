import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../database/prisma.js";
import { verifyPassword, hashPassword } from "./password.js";
import { createSession, destroySession, destroyAllUserSessions, destroyOtherSessions } from "./session.js";
import { disableTwoFactor, enableTwoFactor, renewRecoveryCodes, startTwoFactor, twoFactorStatus, useSecondFactor } from "./twoFactor.js";
import { forgetTrustedNetworks, trustNetwork, useTrustedNetwork } from "./trustedNetworks.js";
import { config } from "../config/config.js";
import { parseOrReject } from "../utils/validate.js";
import { recordAuditLog } from "../logging/auditLog.js";
import { logger } from "../logging/logger.js";
import { registerFailedLogin, clearFailedLogins } from "../security/ipBans.js";
import { recordLogin } from "../security/loginEvents.js";
import { randomBytes } from "node:crypto";
import { findUsernameMatches } from "../users/username.js";
import { savedColor } from "../profile/service.js";

// Unknown users still perform the same password work as incorrect passwords.
const dummyPasswordHash = hashPassword(randomBytes(32).toString("hex"));

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  /** Authenticator or recovery code, sent with the second step of a 2FA login. */
  code: z.string().trim().min(1).max(32).optional(),
});

const passwordSchema = z.object({ password: z.string().min(1).max(256) });
const codeSchema = z.object({ code: z.string().trim().min(1).max(32) });

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256),
});

const cookieOpts = {
  path: "/",
  httpOnly: true,
  sameSite: "lax" as const,
  secure: config.session.cookieSecure,
};

export default async function authRoutes(app: FastifyInstance) {
  /** Requests that check the password or a code get the same limit as the login. */
  const secured = { preHandler: [app.requireAuth, app.requireCsrf], config: { rateLimit: { max: config.loginRateLimit.max, timeWindow: config.loginRateLimit.window } } };

  app.post(
    "/api/auth/login",
    { config: { rateLimit: { max: config.loginRateLimit.max, timeWindow: config.loginRateLimit.window } } },
    async (req, reply) => {
      const body = parseOrReject(loginSchema, req.body, reply);
      if (!body) return;

      const matches = await findUsernameMatches(body.username);
      const user = matches.length === 1 ? await prisma.user.findUnique({ where: { id: matches[0].id } }) : null;

      const valid = await verifyPassword(user?.passwordHash ?? await dummyPasswordHash, body.password);
      if (!user || user.status === "DISABLED" || !valid) {
        logger.warn({ username: body.username }, "Login failed");
        await recordLogin({ user, ip: req.ip, userAgent: req.headers["user-agent"], success: false });
        await registerFailedLogin(req.ip);
        reply.code(401).send({ error: "Invalid username or password" });
        return;
      }

      // An IP address this user confirmed with a code before needs only the password.
      if (user.totpEnabledAt && !(await useTrustedNetwork(user.id, req.ip))) {
        const details = { twoFactorRequired: true };
        // The password was right; the login page now asks for the code.
        if (!body.code) return reply.code(401).send({ error: "Two-factor code required", details });
        if (!(await useSecondFactor(user, body.code))) {
          logger.warn({ username: body.username }, "Login failed: wrong two-factor code");
          await recordLogin({ user, ip: req.ip, userAgent: req.headers["user-agent"], success: false });
          await registerFailedLogin(req.ip);
          return reply.code(401).send({ error: "This code is wrong or was already used", details });
        }
        await trustNetwork(user.id, req.ip);
      }

      clearFailedLogins(req.ip);
      await recordLogin({ user, ip: req.ip, userAgent: req.headers["user-agent"], success: true });

      const { sessionId, csrfToken } = await createSession(user.id, {
        userAgent: req.headers["user-agent"],
        ipAddress: req.ip,
      });

      await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      await recordAuditLog({ userId: user.id, action: "USER_LOGIN", targetType: "User", targetId: user.id });

      // No `expires`/`maxAge` set here on purpose: these become browser
      // *session* cookies, so closing the browser logs the user out, in
      // addition to the server-side session being wiped on every backend
      // restart (see server.ts). The DB-side `expiresAt` TTL still applies
      // as a defense-in-depth absolute expiry.
      reply
        .setCookie(config.session.cookieName, sessionId, cookieOpts)
        // Non-httpOnly so the SPA can read it and echo it back as a CSRF header.
        .setCookie("afk_csrf", csrfToken, { ...cookieOpts, httpOnly: false })
        .send({ id: user.id, username: user.username, role: user.role, color: savedColor(user.dashboardPreferences) });
    },
  );

  app.post("/api/auth/logout", { preHandler: [app.requireAuth, app.requireCsrf] }, async (req, reply) => {
    if (req.session) {
      await destroySession(req.session.sessionId);
      await recordAuditLog({ userId: req.session.user.id, action: "USER_LOGOUT" });
    }
    reply
      .clearCookie(config.session.cookieName, { path: "/" })
      .clearCookie("afk_csrf", { path: "/" })
      .send({ ok: true });
  });

  app.get("/api/auth/me", { preHandler: [app.requireAuth] }, async (req, reply) => {
    reply.send({ user: req.session!.user, csrfToken: req.session!.csrfToken });
  });

  // Self-service password change: any authenticated user may change their
  // own password (distinct from the admin-only /api/users/:id endpoint).
  app.post(
    "/api/auth/change-password",
    secured,
    async (req, reply) => {
      const body = parseOrReject(changePasswordSchema, req.body, reply);
      if (!body) return;

      const user = await prisma.user.findUnique({ where: { id: req.session!.user.id } });
      if (!user || !(await verifyPassword(user.passwordHash, body.currentPassword))) {
        reply.code(401).send({ error: "Current password is incorrect" });
        return;
      }

      const passwordHash = await hashPassword(body.newPassword);
      await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
      await destroyAllUserSessions(user.id);
      await forgetTrustedNetworks(user.id);

      const { sessionId, csrfToken } = await createSession(user.id, {
        userAgent: req.headers["user-agent"],
        ipAddress: req.ip,
      });
      await recordAuditLog({ userId: user.id, action: "USER_CHANGE_PASSWORD", targetType: "User", targetId: user.id });

      reply
        .setCookie(config.session.cookieName, sessionId, cookieOpts)
        .setCookie("afk_csrf", csrfToken, { ...cookieOpts, httpOnly: false })
        .send({ ok: true });
    },
  );

  // ---- Two-factor authentication (every user, for the own login) ----

  app.get("/api/auth/2fa", { preHandler: app.requireAuth }, async (req, reply) => reply.send(await twoFactorStatus(req.session!.user.id)));

  /** Password first, so that an unlocked browser is not enough to change the login. */
  app.post("/api/auth/2fa/setup", secured, async (req, reply) => {
    const body = parseOrReject(passwordSchema, req.body, reply);
    if (!body) return;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.session!.user.id } });
    if (!(await verifyPassword(user.passwordHash, body.password))) return reply.code(400).send({ error: "Password is incorrect" });
    const setup = await startTwoFactor(user);
    if (!setup) return reply.code(409).send({ error: "Two-factor authentication is already on" });
    return reply.send(setup);
  });

  app.post("/api/auth/2fa/enable", secured, async (req, reply) => {
    const body = parseOrReject(codeSchema, req.body, reply);
    if (!body) return;
    const { sessionId, user } = req.session!;
    const recoveryCodes = await enableTwoFactor(user.id, body.code.replace(/\s/g, ""));
    if (!recoveryCodes) return reply.code(400).send({ error: "This code is wrong. Check that the time on your device is set automatically." });
    await trustNetwork(user.id, req.ip);
    // Logins from before were made without the second factor.
    await destroyOtherSessions(user.id, sessionId);
    await recordAuditLog({ userId: user.id, action: "USER_2FA_ENABLE", targetType: "User", targetId: user.id });
    return reply.send({ recoveryCodes });
  });

  app.delete("/api/auth/2fa/verified-ips", secured, async (req, reply) => {
    const userId = req.session!.user.id;
    await forgetTrustedNetworks(userId);
    await recordAuditLog({ userId, action: "USER_2FA_FORGET_IPS", targetType: "User", targetId: userId });
    return reply.send(await twoFactorStatus(userId));
  });

  /** Password and a valid code; used by the two actions below. */
  const confirm = async (req: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    const body = parseOrReject(passwordSchema.extend(codeSchema.shape), req.body, reply);
    if (!body) return null;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.session!.user.id } });
    if (!(await verifyPassword(user.passwordHash, body.password))) { reply.code(400).send({ error: "Password is incorrect" }); return null; }
    if (!(await useSecondFactor(user, body.code))) { reply.code(400).send({ error: "This code is wrong or was already used" }); return null; }
    return user.id;
  };

  app.post("/api/auth/2fa/recovery-codes", secured, async (req, reply) => {
    const userId = await confirm(req, reply);
    if (!userId) return reply;
    await recordAuditLog({ userId, action: "USER_2FA_RECOVERY_CODES", targetType: "User", targetId: userId });
    return reply.send({ recoveryCodes: await renewRecoveryCodes(userId) });
  });

  app.post("/api/auth/2fa/disable", secured, async (req, reply) => {
    const userId = await confirm(req, reply);
    if (!userId) return reply;
    await disableTwoFactor(userId);
    await recordAuditLog({ userId, action: "USER_2FA_DISABLE", targetType: "User", targetId: userId });
    return reply.send({ ok: true });
  });
}
