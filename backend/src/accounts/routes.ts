import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  createAccountSchema,
  updateAccountSchema,
  assignUsersSchema,
  reorderAccountsSchema,
  commandSchema,
  payToSchema,
  quickNamesSchema,
} from "./schemas.js";
import * as accountsService from "./service.js";
import { executeCommand } from "../commands/service.js";
import { clientManager } from "../minecraft/ClientManager.js";
import { getConsoleLogs } from "../logging/consoleLogService.js";
import { parseOrReject } from "../utils/validate.js";
import { recordAuditLog } from "../logging/auditLog.js";
import { prisma } from "../database/prisma.js";
import { z } from "zod";
import { decodeAccountImage, MAX_ACCOUNT_IMAGE_BASE64, replaceAccountImage } from "./images.js";
import { accessLookupSchema, accessLookupRateLimit, findAccessUser } from "../users/accessLookup.js";
import { getMinecraftAvatar } from "../users/minecraftAvatar.js";
import { accountItems, getAccountItem } from "../assets/accountItems.js";
import { isInternalHost } from "../security/ipAddress.js";

export default async function accountsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.requireAuth);

  app.get("/api/minecraft/account-items", async (_req, reply) => reply.send(accountItems));

  /**
   * Guard for admin-only account features (spawner/behavior tuning). Normal users work with a reduced feature set,
   * and that reduction is enforced here rather than only in the UI. Answers 404
   * so the endpoint's existence isn't leaked to non-admins.
   */
  function requireAdminFeature(req: FastifyRequest, reply: FastifyReply): boolean {
    if (req.session!.user.role === "ADMIN") return true;
    reply.code(404).send({ error: "Account not found" });
    return false;
  }

  app.get("/api/minecraft/accounts", async (req, reply) => {
    const query = parseOrReject(z.object({ view: z.enum(["full", "dashboard"]).default("full") }).strict(), req.query, reply);
    if (!query) return;
    const accounts = query.view === "dashboard"
      ? await accountsService.listDashboardAccountsForSession(req.session!)
      : await accountsService.listAccountsForSession(req.session!);
    const statuses = new Map(clientManager.getAllStatuses().map((s) => [s.id, s]));
    reply.send(accounts.map((a) => ({ ...a, live: statuses.get(a.id) })));
  });

  app.get("/api/minecraft/accounts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const account = await accountsService.getAccountForSession(req.session!, id);
    if (!account) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    reply.send({ ...account, live: clientManager.get(id)?.getStatus() });
  });

  app.get("/api/minecraft/accounts/:id/creator-avatar", async (req, reply) => {
    const { id } = req.params as { id: string };
    const account = await prisma.minecraftAccount.findFirst({
      where: { id, ...(req.session!.user.role === "ADMIN" ? {} : { assignments: { some: { userId: req.session!.user.id } } }) },
      select: { createdBy: { select: { minecraftUsername: true } } },
    });
    if (!account) return reply.code(404).send({ error: "Account not found" });
    const username = account.createdBy?.minecraftUsername;
    if (!username) return reply.code(404).send({ error: "Minecraft username not assigned" });
    const image = await getMinecraftAvatar(username);
    if (!image) return reply.code(502).send({ error: "Minecraft avatar unavailable" });
    return reply.type("image/png").send(image);
  });

  app.get("/api/minecraft/accounts/:id/image", async (req, reply) => {
    const { id } = req.params as { id: string };
    reply.header("Cache-Control", "private, no-store");
    if (!(await accountsService.hasAccountAccess(req.session!, id))) {
      return reply.code(404).send({ error: "Account not found" });
    }
    const image = await prisma.accountImage.findUnique({ where: { minecraftAccountId: id } });
    if (!image) return reply.code(404).send({ error: "Account image not found" });
    return reply.type("image/png").send(Buffer.from(image.data));
  });

  app.put("/api/minecraft/accounts/:id/image", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await accountsService.hasAccountAccess(req.session!, id))) {
      return reply.code(404).send({ error: "Account not found" });
    }
    const body = parseOrReject(z.union([
      z.object({ image: z.string().max(MAX_ACCOUNT_IMAGE_BASE64) }).strict(),
      z.object({ itemId: z.string().min(1).max(128) }).strict(),
    ]), req.body, reply);
    if (!body) return;
    const data = "itemId" in body ? await getAccountItem(body.itemId) : decodeAccountImage(body.image);
    if (!data) return reply.code(400).send({ error: "Invalid account image (PNG, up to 256 × 256 pixels)" });
    const update = await replaceAccountImage(id, data);
    await recordAuditLog({ userId: req.session!.user.id, action: "ACCOUNT_IMAGE_UPDATE", targetType: "MinecraftAccount", targetId: id });
    return reply.send(update);
  });

  app.get("/api/minecraft/accounts/:id/logs", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await accountsService.hasAccountAccess(req.session!, id))) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    const { limit, before } = req.query as { limit?: string; before?: string };
    reply.send(await getConsoleLogs(id, limit ? Number(limit) : undefined, before));
  });

  app.get("/api/minecraft/accounts/:id/earnings", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await accountsService.hasAccountAccess(req.session!, id))) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    reply.send(await accountsService.getEarningsSummary(id));
  });

  app.get("/api/minecraft/accounts/:id/earnings/history", async (req, reply) => {
    const { id } = req.params as { id: string };
    reply.header("Cache-Control", "private, no-store");
    if (!(await accountsService.hasAccountAccess(req.session!, id))) {
      return reply.code(404).send({ error: "Account not found" });
    }
    const query = parseOrReject(z.object({ range: z.enum(["30m", "1h", "6h", "24h"]).default("1h") }).strict(), req.query, reply);
    if (!query) return;
    reply.send(await accountsService.getEarningsHistory(id, query.range));
  });

  // ---- Management ----
  // Creating an account is open to any authenticated user (they become the
  // sole assignee automatically); editing/deleting an account is allowed for
  // admins OR any user already assigned to it. Granting *other* users access
  // is allowed for admins and for the account's creator/operator.

  /** Only admins may point a bot at a server inside the home network. */
  async function rejectsHost(req: FastifyRequest, reply: FastifyReply, host: string): Promise<boolean> {
    if (req.session!.user.role === "ADMIN" || !(await isInternalHost(host))) return false;
    reply.code(400).send({ error: "This server address is not allowed" });
    return true;
  }

  app.post("/api/minecraft/accounts", { preHandler: app.requireCsrf }, async (req, reply) => {
    const body = parseOrReject(createAccountSchema, req.body, reply);
    if (!body || await rejectsHost(req, reply, body.serverHost)) return;

    const account = await accountsService.createAccount(body, req.session!).catch((err) => {
      if (err.code === "P2002") {
        reply.code(409).send({ error: "Account name already exists" });
        return null;
      }
      throw err;
    });
    if (!account) return;

    const full = await accountsService.getFullAccount(account.id);
    if (full) clientManager.register(full);

    await recordAuditLog({
      userId: req.session!.user.id,
      action: "ACCOUNT_CREATE",
      targetType: "MinecraftAccount",
      targetId: account.id,
      details: { name: account.name, serverHost: account.serverHost },
    });
    reply.code(201).send(account);
  });

  app.patch("/api/minecraft/accounts/:id", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = parseOrReject(updateAccountSchema, req.body, reply);
    if (!body) return;

    const allowed = await accountsService.canAccessAccount(req.session!, id);
    if (!allowed) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }

    if (body.serverHost !== undefined && body.serverHost !== (await accountsService.getFullAccount(id))?.serverHost && await rejectsHost(req, reply, body.serverHost)) return;

    const account = await accountsService.updateAccount(id, body).catch(() => null);
    if (!account) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }

    const full = await accountsService.getFullAccount(id);
    if (full) clientManager.register(full);

    // Changing the Minecraft version only takes effect on the next
    // connection, so if the client is currently connected we proactively
    // restart it — this makes the version dropdown feel "live" instead of
    // silently doing nothing until the user manually restarts.
    if (body.minecraftVersion !== undefined) {
      const liveStatus = clientManager.get(id)?.getStatus().status;
      if (liveStatus && liveStatus !== "OFFLINE") {
        await clientManager.restart(id);
      }
    }

    await recordAuditLog({
      userId: req.session!.user.id,
      action: "ACCOUNT_UPDATE",
      targetType: "MinecraftAccount",
      targetId: id,
      details: body,
    });
    reply.send(account);
  });

  app.delete("/api/minecraft/accounts/:id", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const allowed = await accountsService.canAccessAccount(req.session!, id);
    if (!allowed) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    clientManager.unregister(id);
    await accountsService.deleteAccount(id).catch(() => undefined);
    await recordAuditLog({
      userId: req.session!.user.id,
      action: "ACCOUNT_DELETE",
      targetType: "MinecraftAccount",
      targetId: id,
    });
    reply.code(204).send();
  });

  app.put(
    "/api/minecraft/accounts/reorder",
    { preHandler: app.requireCsrf },
    async (req, reply) => {
      const body = parseOrReject(reorderAccountsSchema, req.body, reply);
      if (!body) return;
      const ok = await accountsService.reorderAccountsForSession(req.session!, body.accountIds);
      if (!ok) {
        reply.code(400).send({ error: "Invalid account order payload" });
        return;
      }
      await recordAuditLog({
        userId: req.session!.user.id,
        action: "ACCOUNT_REORDER",
        targetType: "MinecraftAccount",
        details: { count: body.accountIds.length },
      });
      reply.send({ ok: true });
    },
  );

  app.put(
    "/api/minecraft/accounts/:id/assignments",
    { preHandler: app.requireCsrf },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      // Admins and the account's own operator/creator may manage access.
      if (!(await accountsService.canManageAssignments(req.session!, id))) {
        reply.code(404).send({ error: "Account not found" });
        return;
      }
      const body = parseOrReject(assignUsersSchema, req.body, reply);
      if (!body) return;

      // A non-admin operator must never accidentally remove their own access to
      // an account they manage, so their own id is always kept in the set.
      const userIds =
        req.session!.user.role === "ADMIN"
          ? body.userIds
          : Array.from(new Set([...body.userIds, req.session!.user.id]));

      await accountsService.setAssignments(id, userIds);
      await recordAuditLog({
        userId: req.session!.user.id,
        action: "ACCOUNT_ASSIGN",
        targetType: "MinecraftAccount",
        targetId: id,
        details: { userIds },
      });
      reply.send({ ok: true });
    },
  );

  app.post("/api/minecraft/accounts/:id/assignments/lookup", { preHandler: app.requireCsrf, config: { rateLimit: accessLookupRateLimit } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await accountsService.canManageAssignments(req.session!, id)) || !(await accountsService.getAccountForSession(req.session!, id))) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    const body = parseOrReject(accessLookupSchema, req.body, reply);
    if (!body) return;
    const user = await findAccessUser(body.username);
    if (!user) return reply.code(404).send({ error: "Nicht registrierter Benutzername" });
    reply.send(user);
  });

  // ---- Lifecycle control (assigned users or admin) ----

  app.post("/api/minecraft/accounts/:id/start", { preHandler: app.requireCsrf }, async (req, reply) => {
    await guardedLifecycle(req, reply, (id) => {
      const started = clientManager.start(id);
      return started;
    }, "ACCOUNT_START");
  });

  app.post("/api/minecraft/accounts/:id/stop", { preHandler: app.requireCsrf }, async (req, reply) => {
    await guardedLifecycle(req, reply, (id) => clientManager.stop(id), "ACCOUNT_STOP");
  });

  app.post("/api/minecraft/accounts/:id/restart", { preHandler: app.requireCsrf }, async (req, reply) => {
    await guardedLifecycle(req, reply, (id) => clientManager.restart(id), "ACCOUNT_RESTART");
  });

  app.post(
    "/api/minecraft/accounts/:id/clean-spawner",
    { preHandler: app.requireCsrf },
    async (req, reply) => {
      await guardedLifecycle(req, reply, (id) => clientManager.cleanSpawner(id), "ACCOUNT_CLEAN_SPAWNER");
    },
  );

  // "Pay now" in the Auto Pay settings: the same run as at midnight.
  app.post("/api/minecraft/accounts/:id/auto-pay", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await accountsService.canAccessAccount(req.session!, id))) return reply.code(404).send({ error: "Account not found" });
    const result = clientManager.get(id)?.payNow() ?? "OFFLINE";
    if (result === "NO_NAME") return reply.code(409).send({ error: "Enter and save a Minecraft name first" });
    if (result === "OFFLINE") return reply.code(409).send({ error: "The account must be online to pay" });
    await recordAuditLog({ userId: req.session!.user.id, action: "ACCOUNT_AUTO_PAY", targetType: "MinecraftAccount", targetId: id });
    return reply.send({ ok: true });
  });

  for (const [path, list, action] of [["tpa-names", "tpaNames", "ACCOUNT_TPA_NAMES"], ["pay-names", "payNames", "ACCOUNT_PAY_NAMES"]] as const) {
    app.put(`/api/minecraft/accounts/:id/${path}`, { preHandler: app.requireCsrf }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = parseOrReject(quickNamesSchema, req.body, reply);
      if (!body) return;
      if (!(await accountsService.canAccessAccount(req.session!, id))) return reply.code(404).send({ error: "Account not found" });
      const names = await accountsService.setQuickNames(id, list, body.names).catch(() => null);
      if (!names) return reply.code(404).send({ error: "Account not found" });
      await recordAuditLog({ userId: req.session!.user.id, action, targetType: "MinecraftAccount", targetId: id, details: { names } });
      return reply.send({ names });
    });
  }

  /** The PAY quick button: the whole balance to one saved player, once. */
  app.post("/api/minecraft/accounts/:id/pay", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = parseOrReject(payToSchema, req.body, reply);
    if (!body) return;
    if (!(await accountsService.canAccessAccount(req.session!, id))) return reply.code(404).send({ error: "Account not found" });
    if (!(await accountsService.hasPayName(id, body.name))) return reply.code(409).send({ error: "Save this name first" });
    if (clientManager.get(id)?.payTo(body.name) !== "OK") return reply.code(409).send({ error: "The account must be online to pay" });
    await recordAuditLog({ userId: req.session!.user.id, action: "ACCOUNT_PAY", targetType: "MinecraftAccount", targetId: id, details: { name: body.name } });
    return reply.send({ ok: true });
  });

  app.post("/api/minecraft/accounts/:id/command", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = parseOrReject(commandSchema, req.body, reply);
    if (!body) return;

    const result = await executeCommand(req.session!, id, body.command);
    if (!result.ok) {
      const codes = { FORBIDDEN: 403, NOT_FOUND: 404, OFFLINE: 409 } as const;
      reply.code(codes[result.reason]).send({ error: result.reason });
      return;
    }

    await recordAuditLog({
      userId: req.session!.user.id,
      action: "ACCOUNT_COMMAND",
      targetType: "MinecraftAccount",
      targetId: id,
      details: { command: body.command },
    });
    reply.send(result);
  });

  async function guardedLifecycle(
    req: FastifyRequest,
    reply: FastifyReply,
    action: (id: string) => boolean | Promise<boolean>,
    auditAction: string,
  ) {
    const { id } = req.params as { id: string };
    const allowed = await accountsService.canAccessAccount(req.session!, id);
    if (!allowed) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    const account = await prisma.minecraftAccount.findUnique({ where: { id }, select: { createdBy: { select: { status: true } } } });
    if (!account) {
      reply.code(404).send({ error: "Account not found" });
      return;
    }
    if (account.createdBy?.status === "DISABLED" && (auditAction === "ACCOUNT_START" || auditAction === "ACCOUNT_RESTART")) {
      reply.code(409).send({ error: "The user who added this account is disabled, so it cannot be started" });
      return;
    }
    const ok = await action(id);
    if (!ok) {
      reply.code(500).send({ error: "Operation failed" });
      return;
    }
    await recordAuditLog({ userId: req.session!.user.id, action: auditAction, targetType: "MinecraftAccount", targetId: id });
    reply.send({ ok: true });
  }
}
