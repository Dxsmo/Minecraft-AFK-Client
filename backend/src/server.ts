import { purgeRetiredData } from "./database/retiredData.js";
import { buildApp } from "./app.js";
import { config } from "./config/config.js";
import { logger } from "./logging/logger.js";
import { bootstrapAdmin } from "./auth/bootstrapAdmin.js";
import { pruneExpiredSessions, clearAllSessions } from "./auth/session.js";
import { clientManager } from "./minecraft/ClientManager.js";
import { AutoPayScheduler } from "./minecraft/autoPay.js";
import { disconnectDatabase } from "./database/prisma.js";
import { pruneOldEarnings, purgeStoredPasswords } from "./accounts/service.js";
import { loadBannedIps } from "./security/ipBans.js";
import { importSessionLogins, pruneLoginEvents } from "./security/loginEvents.js";
import { pruneOldDeaths } from "./deaths/service.js";
import { flushConsoleLogs } from "./logging/consoleLogService.js";
import { flushSellEarnings } from "./minecraft/earningPersistence.js";
import { initializeDatabase } from "./database/prisma.js";
import { backups, systemMonitor } from "./system/instance.js";

const SESSION_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // hourly

async function main() {
  await initializeDatabase();
  await purgeRetiredData();
  await bootstrapAdmin();
  // Strip any Minecraft passwords still stored on legacy accounts. Accounts are
  // preserved; only the stored password is removed (device-code sign-in only).
  const purged = await purgeStoredPasswords();
  if (purged > 0) logger.info({ purged }, "Cleared stored Minecraft passwords from existing accounts");
  await importSessionLogins().catch((err) => logger.error({ err }, "Failed to import earlier logins"));
  // Every backend restart requires everyone to log in again (explicit
  // product requirement), rather than resuming previously-valid sessions.
  await clearAllSessions();
  await pruneOldEarnings();
  await pruneOldDeaths();
  await pruneLoginEvents();
  await loadBannedIps();
  await clientManager.loadAll();

  const app = await buildApp();
  const autoPay = new AutoPayScheduler((time, delayMs) => clientManager.autoPay(time, delayMs));
  systemMonitor.start();
  backups.start();
  autoPay.start();

  const pruneInterval = setInterval(() => {
    pruneOldEarnings().catch((err) => logger.error({ err }, "Failed to prune old earnings"));
    pruneOldDeaths().catch((err) => logger.error({ err }, "Failed to prune old deaths"));
    pruneLoginEvents().catch((err) => logger.error({ err }, "Failed to prune login events"));
    pruneExpiredSessions().catch((err) => logger.error({ err }, "Failed to prune sessions"));
  }, SESSION_PRUNE_INTERVAL_MS);

  await app.listen({ host: config.host, port: config.port });
  logger.info({ host: config.host, port: config.port }, "AFK backend listening");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down gracefully...");
    clearInterval(pruneInterval);
    systemMonitor.stop();
    backups.stop();
    autoPay.stop();
    await clientManager.shutdownAll();
    await app.close();
    await Promise.all([flushConsoleLogs(), flushSellEarnings()]);
    await disconnectDatabase();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // Last line of defense: never let one unexpected error crash the whole
  // service (which would disconnect every Minecraft client at once).
  process.on("uncaughtException", (err) => {
    logger.error({ err }, "Uncaught exception");
  });
  process.on("unhandledRejection", (err) => {
    logger.error({ err }, "Unhandled promise rejection");
  });
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
