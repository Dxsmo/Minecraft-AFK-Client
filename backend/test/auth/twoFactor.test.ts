import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { config } from "../../src/config/config.js";
import { prisma } from "../../src/database/prisma.js";
import { hashPassword } from "../../src/auth/password.js";
import { createSession } from "../../src/auth/session.js";
import { base32, matchTotp, totpCode, totpStep, totpUri } from "../../src/auth/totp.js";
import { useSecondFactor } from "../../src/auth/twoFactor.js";
import { loadBannedIps } from "../../src/security/ipBans.js";

describe("one-time codes", () => {
  it("matches the RFC 6238 test vectors every authenticator app uses", () => {
    const secret = base32(Buffer.from("12345678901234567890"));
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [20000000000, "353130"]] as const)
      expect(totpCode(secret, totpStep(seconds * 1000))).toBe(code);
    expect(matchTotp(secret, "287082", 59_000 + 30_000)).toBe(1);
    expect(matchTotp(secret, "287082", 59_000 + 61_000)).toBeNull();
    for (const code of ["", "28708", "abcdef", "2870820"]) expect(matchTotp(secret, code, 59_000)).toBeNull();
  });
  it("builds the address for the QR code", () => {
    expect(totpUri("ABC", "Desmo")).toBe("otpauth://totp/Minecraft%20AFK:Desmo?secret=ABC&issuer=Minecraft%20AFK&algorithm=SHA1&digits=6&period=30");
  });
});

let app: Awaited<ReturnType<typeof buildApp>>, passwordHash: string, counter = 0;
beforeAll(async () => { passwordHash = await hashPassword("correct-password"); app = await buildApp(); });
beforeEach(async () => { await prisma.bannedIp.deleteMany(); await prisma.user.deleteMany(); await loadBannedIps(); });
afterAll(async () => { await prisma.bannedIp.deleteMany(); await prisma.user.deleteMany(); await loadBannedIps(); await app.close(); });

// A fresh address per request keeps the rate limit out of these tests.
const ip = () => `203.0.${113 + (++counter >> 8)}.${counter & 255}`;
async function person(username: string, role: "ADMIN" | "USER" = "USER") {
  const user = await prisma.user.create({ data: { username, passwordHash, role } });
  const session = await createSession(user.id, {});
  const send = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => app.inject({ method, url, payload, headers: {
    "x-forwarded-for": ip(), cookie: `${config.session.cookieName}=${session.sessionId}`, "x-csrf-token": session.csrfToken } });
  return { user, session, send };
}
const login = (username: string, code?: string, password = "correct-password") =>
  app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": ip() }, payload: { username, password, ...(code ? { code } : {}) } });
const nextCode = (secret: string, ahead = 0) => totpCode(secret, totpStep() + ahead);

async function enabled(username: string, role: "ADMIN" | "USER" = "USER") {
  const someone = await person(username, role);
  const { secret } = (await someone.send("POST", "/api/auth/2fa/setup", { password: "correct-password" })).json();
  const { recoveryCodes } = (await someone.send("POST", "/api/auth/2fa/enable", { code: nextCode(secret, -1) })).json();
  return { ...someone, secret: secret as string, recoveryCodes: recoveryCodes as string[] };
}

describe("two-factor login", () => {
  it("is only active after the first code, then ends older logins and hides every secret", async () => {
    const someone = await person("two-factor"), other = await createSession(someone.user.id, {});
    expect((await someone.send("POST", "/api/auth/2fa/setup", { password: "wrong" })).statusCode).toBe(400);
    const setup = (await someone.send("POST", "/api/auth/2fa/setup", { password: "correct-password" })).json();
    expect(setup.uri).toContain(`secret=${setup.secret}`);
    expect((await login("two-factor")).statusCode).toBe(200);
    expect((await someone.send("POST", "/api/auth/2fa/enable", { code: "000000" })).statusCode).toBe(400);
    const { recoveryCodes } = (await someone.send("POST", "/api/auth/2fa/enable", { code: `${nextCode(setup.secret).slice(0, 3)} ${nextCode(setup.secret).slice(3)}` })).json();
    expect(recoveryCodes).toHaveLength(10); expect(recoveryCodes[0]).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(await prisma.session.findUnique({ where: { id: other.sessionId } })).toBeNull();
    expect((await someone.send("GET", "/api/auth/2fa")).json()).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect((await someone.send("POST", "/api/auth/2fa/setup", { password: "correct-password" })).statusCode).toBe(409);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: someone.user.id } });
    expect(stored.recoveryCodes).not.toContain(recoveryCodes[0]);
    const admin = await person("some-admin", "ADMIN");
    const listed = (await admin.send("GET", "/api/users")).body;
    expect(listed).toContain("totpEnabledAt"); expect(listed).not.toContain(setup.secret); expect(listed).not.toContain("recoveryCodes");
  });

  it("asks for the code, accepts each one once and gives no hint for a wrong password", async () => {
    const { user, secret, recoveryCodes } = await enabled("code-user");
    const missing = await login("code-user");
    expect(missing.statusCode).toBe(401); expect(missing.json()).toMatchObject({ details: { twoFactorRequired: true } });
    expect(missing.headers["set-cookie"]).toBeUndefined();
    const wrong = await login("code-user", nextCode(secret), "wrong-password");
    expect(wrong.json()).toEqual({ error: "Invalid username or password" });
    expect((await login("code-user", "000000")).statusCode).toBe(401);
    expect((await login("code-user", nextCode(secret))).statusCode).toBe(200);
    expect((await login("code-user", nextCode(secret))).statusCode).toBe(401);
    expect((await login("code-user", recoveryCodes[3].toLowerCase())).statusCode).toBe(200);
    expect((await login("code-user", recoveryCodes[3])).statusCode).toBe(401);
    const failures = await prisma.loginEvent.count({ where: { userId: user.id, success: false } });
    expect(failures).toBe(4);
    // Two requests with the same code at once: only one gets in.
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const results = await Promise.all([useSecondFactor(row, nextCode(secret, 1)), useSecondFactor(row, nextCode(secret, 1))]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("asks for the code once per IP address and account", async () => {
    const { user, secret, recoveryCodes, send } = await enabled("ip-user"), other = await enabled("ip-other");
    const from = (address: string, username = "ip-user", code?: string, password = "correct-password") => app.inject({ method: "POST", url: "/api/auth/login",
      headers: { "x-forwarded-for": address }, payload: { username, password, ...(code ? { code } : {}) } });
    const home = "198.51.100.20";
    expect((await from(home)).json().details).toEqual({ twoFactorRequired: true });
    expect((await from(home, "ip-user", nextCode(secret))).statusCode).toBe(200);
    expect((await from(home)).statusCode).toBe(200);
    expect((await from(home, "ip-user", undefined, "wrong")).statusCode).toBe(401);
    // Another address, and another account from the same address, are not verified.
    expect((await from("198.51.100.21")).statusCode).toBe(401);
    expect((await from(home, "ip-other")).statusCode).toBe(401);
    // An IPv6 household counts as one connection; its devices change addresses all the time.
    expect((await from("2001:db8:7:1::aaaa", "ip-user", recoveryCodes[0])).statusCode).toBe(200);
    expect((await from("2001:db8:7:1:ffff::1")).statusCode).toBe(200);
    expect((await from("2001:db8:7:2::1")).statusCode).toBe(401);
    // The address of the proxy itself would stand for everybody.
    expect((await from("172.18.0.5", "ip-user", recoveryCodes[1])).statusCode).toBe(200);
    expect((await from("172.18.0.5")).statusCode).toBe(401);
    expect((await send("GET", "/api/auth/2fa")).json().verifiedIps).toEqual(expect.arrayContaining([home, "2001:db8:7:1::"]));

    await prisma.trustedNetwork.updateMany({ where: { userId: user.id, network: home }, data: { lastUsedAt: new Date(Date.now() - 31 * 86_400_000) } });
    expect((await from(home)).statusCode).toBe(401);
    expect((await from(home, "ip-user", recoveryCodes[2])).statusCode).toBe(200);
    expect((await send("DELETE", "/api/auth/2fa/verified-ips")).json()).toMatchObject({ enabled: true, verifiedIps: [] });
    expect((await from(home)).statusCode).toBe(401);

    // A new password from an admin also ends the trust.
    expect((await from(home, "ip-other", other.recoveryCodes[0])).statusCode).toBe(200);
    const admin = await person("ip-admin", "ADMIN");
    await admin.send("PATCH", `/api/users/${other.user.id}`, { password: "another-password" });
    expect((await from(home, "ip-other", undefined, "another-password")).json().details).toEqual({ twoFactorRequired: true });
  });

  it("stops checking codes after ten wrong ones, no matter from how many addresses", async () => {
    const { user, secret } = await enabled("guess-user"), admin = await person("guess-admin", "ADMIN");
    for (let i = 0; i < 10; i++) expect((await login("guess-user", "000000")).statusCode).toBe(401);
    const blocked = await login("guess-user", nextCode(secret));
    expect(blocked.statusCode).toBe(429); expect(blocked.json().error).toContain("15 minutes"); expect(blocked.headers["set-cookie"]).toBeUndefined();
    await admin.send("DELETE", `/api/users/${user.id}/2fa`);
    expect((await login("guess-user")).statusCode).toBe(200);
  });

  it("needs password and code to renew recovery codes or to switch it off", async () => {
    const { send, secret, recoveryCodes } = await enabled("off-user");
    expect((await send("POST", "/api/auth/2fa/disable", { password: "wrong", code: nextCode(secret) })).statusCode).toBe(400);
    expect((await send("POST", "/api/auth/2fa/disable", { password: "correct-password", code: "123456" })).statusCode).toBe(400);
    const renewed = (await send("POST", "/api/auth/2fa/recovery-codes", { password: "correct-password", code: nextCode(secret) })).json().recoveryCodes;
    expect((await login("off-user", recoveryCodes[0])).statusCode).toBe(401);
    expect((await send("POST", "/api/auth/2fa/disable", { password: "correct-password", code: renewed[0] })).statusCode).toBe(200);
    expect((await login("off-user")).statusCode).toBe(200);
  });

  it("lets only an admin reset it for someone else", async () => {
    const target = await enabled("lost-phone"), stranger = await person("stranger"), admin = await person("the-admin", "ADMIN");
    expect((await stranger.send("DELETE", `/api/users/${target.user.id}/2fa`)).statusCode).toBe(403);
    expect((await admin.send("DELETE", `/api/users/${target.user.id}/2fa`)).json()).toMatchObject({ totpEnabledAt: null });
    expect((await login("lost-phone")).statusCode).toBe(200);
  });

  it("offers backups only to admins and downloads only with 2FA", async () => {
    const user = await person("no-admin"), admin = await person("plain-admin", "ADMIN"), secured = await enabled("safe-admin", "ADMIN");
    expect((await user.send("GET", "/api/system/backups")).statusCode).toBe(403);
    expect((await admin.send("GET", "/api/system/backups")).json()).toMatchObject({ keep: 7, running: false });
    expect((await admin.send("GET", "/api/system/backups/afk-backup-20261226-043000.tar.gz")).statusCode).toBe(403);
    expect((await secured.send("GET", "/api/system/backups/afk-backup-20261226-043000.tar.gz")).statusCode).toBe(404);
  });
});
