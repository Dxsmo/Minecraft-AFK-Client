import { config } from "../config/config.js";
import { clientManager } from "../minecraft/ClientManager.js";
import { SystemMonitor } from "./monitor.js";

export const systemMonitor = new SystemMonitor({ dataDir: config.dataDir, bots: () => clientManager.getBotProcesses() });
