import type { FastifyInstance } from "fastify";
import net from "node:net";
import { z } from "zod";
import { parseOrReject } from "../utils/validate.js";
import { recordAuditLog } from "../logging/auditLog.js";
import { banIp, unbanIp, listBannedIps } from "./ipBans.js";
import { ipNetwork, isLocalAddress } from "./ipAddress.js";
import { listLogins } from "./loginEvents.js";
import { destroySessionsFromNetwork } from "../auth/session.js";

const banIpSchema = z.object({
  ip: z
    .string()
    .trim()
    .max(45)
    .refine((v) => net.isIP(v) !== 0, { message: "Must be a valid IPv4 or IPv6 address" }),
  reason: z.string().max(200).optional(),
});

const loginsSchema = z.object({
  userId: z.string().min(1).max(160).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(50),
}).strict();

/** Admin-only login history and IP ban management. */
export default async function securityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", app.requireAdmin);

  app.get("/api/security/logins", async (req, reply) => {
    const query = parseOrReject(loginsSchema, req.query, reply);
    if (!query) return;
    reply.send(await listLogins(query, req.ip));
  });

  app.get("/api/security/ip-bans", async (_req, reply) => {
    reply.send(await listBannedIps());
  });

  app.post("/api/security/ip-bans", { preHandler: app.requireCsrf }, async (req, reply) => {
    const body = parseOrReject(banIpSchema, req.body, reply);
    if (!body) return;
    // Never let an admin lock themselves out via the IP they're calling from.
    if (ipNetwork(body.ip) === ipNetwork(req.ip)) {
      reply.code(400).send({ error: "You cannot ban your own current IP address" });
      return;
    }
    // Behind the proxy every visitor could share such an address.
    if (isLocalAddress(body.ip)) {
      reply.code(400).send({ error: "Local network addresses cannot be banned" });
      return;
    }
    await banIp(body.ip, { reason: body.reason, createdById: req.session!.user.id });
    // Whoever is logged in from there is thrown out right away, open live connections included.
    const endedSessions = await destroySessionsFromNetwork(ipNetwork(body.ip), req.session!.sessionId);
    await recordAuditLog({
      userId: req.session!.user.id,
      action: "IP_BAN",
      targetType: "BannedIp",
      targetId: ipNetwork(body.ip),
      details: { reason: body.reason, endedSessions },
    });
    reply.code(201).send({ ok: true, ip: ipNetwork(body.ip), endedSessions });
  });

  app.delete("/api/security/ip-bans/:ip", { preHandler: app.requireCsrf }, async (req, reply) => {
    const { ip } = req.params as { ip: string };
    await unbanIp(ip);
    await recordAuditLog({
      userId: req.session!.user.id,
      action: "IP_UNBAN",
      targetType: "BannedIp",
      targetId: ip,
    });
    reply.code(204).send();
  });
}
