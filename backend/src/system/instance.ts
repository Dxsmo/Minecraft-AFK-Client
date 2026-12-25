import { config } from "../config/config.js";
import { clientManager } from "../minecraft/ClientManager.js";
import { MemoryGuard } from "./memoryGuard.js";
import { SystemMonitor } from "./monitor.js";

const bots = () => clientManager.getBotProcesses();
export const systemMonitor = new SystemMonitor({ dataDir: config.dataDir, bots });
export const memoryGuard = new MemoryGuard({ bots, recycle: (id, reason) => clientManager.get(id)?.recycle(reason) ?? false });
