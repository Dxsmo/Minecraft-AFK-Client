import os from "node:os";
import type { FastifyInstance } from "fastify";
import { clientManager } from "../minecraft/ClientManager.js";
import { prisma } from "../database/prisma.js";
import { createReadStream } from "node:fs";
import { twoFactorStatus } from "../auth/twoFactor.js";
import { recordAuditLog } from "../logging/auditLog.js";
import { backups, systemMonitor } from "../system/instance.js";
import { minecraftVersionCatalog } from "../minecraft/versions.js";
const versions = minecraftVersionCatalog();

const startedAt = Date.now();

/**
 * Lightweight system status endpoint. Uses only cheap, built-in `os` module
 * calls (no external monitoring agent) to keep resource usage minimal on a
 * Raspberry Pi. CPU load is a 1-minute average snapshot, not a live sampler.
 */
export default async function systemRoutes(app: FastifyInstance) {
  app.get("/api/minecraft/versions", { preHandler: app.requireAuth }, async () => versions);

  // Live load of the Raspberry Pi (admin page "Raspberry Pi").
  app.get("/api/system/monitor", { preHandler: app.requireAdmin }, async (_req, reply) => {
    const { processes, ...snapshot } = await systemMonitor.snapshot();
    const accounts = new Map((await prisma.minecraftAccount.findMany({
      where: { id: { in: processes.flatMap(entry => entry.id ?? []) } },
      select: { id: true, displayName: true, createdBy: { select: { username: true } } },
    })).map(account => [account.id, account]));
    reply.send({ ...snapshot, processes: processes.map(entry => {
      const account = entry.id ? accounts.get(entry.id) : undefined;
      return { ...entry, name: account?.displayName.trim() || entry.name, owner: account?.createdBy?.username ?? null };
    }) });
  });

  app.get("/api/system/monitor/history", { preHandler: app.requireAdmin }, async (_req, reply) => {
    reply.send(systemMonitor.history());
  });

  app.get("/api/system/backups", { preHandler: app.requireAdmin }, async (_req, reply) => reply.send(await backups.status()));

  app.post("/api/system/backups", { preHandler: [app.requireAdmin, app.requireCsrf] }, async (req, reply) => {
    // Takes a while on an SD card; the page follows the status.
    backups.create().catch(() => {});
    await recordAuditLog({ userId: req.session!.user.id, action: "BACKUP_CREATE" });
    return reply.code(202).send(await backups.status());
  });

  // A backup holds the Microsoft sign-ins of every account, so a password alone is not enough.
  app.get("/api/system/backups/:name", { preHandler: app.requireAdmin }, async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!(await twoFactorStatus(req.session!.user.id)).enabled) return reply.code(403).send({ error: "Turn on two-factor authentication to download backups" });
    const file = await backups.file(name);
    if (!file) return reply.code(404).send({ error: "Backup not found" });
    await recordAuditLog({ userId: req.session!.user.id, action: "BACKUP_DOWNLOAD", details: { name } });
    return reply.header("Content-Disposition", `attachment; filename="${name}"`).header("Content-Length", file.sizeBytes)
      .type("application/gzip").send(createReadStream(file.path));
  });

  app.get("/api/system/status", { preHandler: app.requireAuth }, async (req, reply) => {
    const statuses = clientManager.getAllStatuses();
    const visible =
      req.session!.user.role === "ADMIN"
        ? statuses
        : statuses.filter(() => false); // non-admins get counts via /api/minecraft/accounts instead

    const totalMem = os.totalmem();
    const freeMem = os.freemem();

    reply.send({
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      systemUptimeSeconds: os.uptime(),
      cpu: {
        loadAvg1m: os.loadavg()[0],
        cores: os.cpus().length,
      },
      memory: {
        totalBytes: totalMem,
        freeBytes: freeMem,
        usedBytes: totalMem - freeMem,
      },
      clients: {
        total: statuses.length,
        online: statuses.filter((s) => s.status === "ONLINE").length,
        offline: statuses.filter((s) => s.status === "OFFLINE").length,
        error: statuses.filter((s) => s.status === "ERROR").length,
      },
      visibleClients: req.session!.user.role === "ADMIN" ? visible : undefined,
    });
  });
}
