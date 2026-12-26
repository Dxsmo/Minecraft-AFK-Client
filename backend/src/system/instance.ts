import path from "node:path";
import { config } from "../config/config.js";
import { clientManager } from "../minecraft/ClientManager.js";
import { BackupService } from "./backup.js";
import { SystemMonitor } from "./monitor.js";

export const systemMonitor = new SystemMonitor({ dataDir: config.dataDir, bots: () => clientManager.getBotProcesses() });
/** docker-compose.yml mounts the stack's .env read-only next to the app. */
export const backups = new BackupService({ dataDir: config.dataDir, backupDir: config.backupDir, database: config.databaseFile,
  envFile: path.resolve(process.cwd(), "stack.env") });
