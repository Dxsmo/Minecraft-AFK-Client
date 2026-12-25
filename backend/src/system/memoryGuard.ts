import { readFile } from "node:fs/promises";
import { logger } from "../logging/logger.js";
import type { BotProcessInfo } from "./monitor.js";
import { parseMemory, parseProcessMemory } from "./procfs.js";

const CHECK_EVERY_MS = 30_000;
/** Far above any healthy account (roughly 150-300 MB). */
const ACCOUNT_LIMIT_BYTES = 700 * 1024 * 1024;
/** Below this share of free memory the Pi starts swapping and everything stalls. */
const LOW_MEMORY_SHARE = 0.07;
const LOW_MEMORY_MIN_ACCOUNT_BYTES = 200 * 1024 * 1024;
const RELIEF_PAUSE_MS = 5 * 60_000;
/** One reading can be a short spike; two in a row are not. */
const CONFIRMATIONS = 2;

type Options = { bots: () => BotProcessInfo[]; recycle: (id: string, reason: string) => boolean; proc?: string; clock?: () => number };

/**
 * Keeps one growing account from taking the whole Pi down. Restarting it costs
 * a few seconds offline; running out of memory takes the website, the login
 * and every other account with it.
 */
export class MemoryGuard {
  private readonly proc: string;
  private readonly clock: () => number;
  private readonly over = new Map<number, number>();
  private low = 0;
  private relievedAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: Options) {
    this.proc = options.proc ?? "/proc";
    this.clock = options.clock ?? Date.now;
  }

  start(): void {
    this.timer ??= setInterval(() => void this.check().catch(err => logger.error({ err }, "Memory guard failed")), CHECK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async check(): Promise<void> {
    const read = (file: string) => readFile(`${this.proc}/${file}`, "utf8").catch(() => "");
    const [meminfo, ...accounts] = await Promise.all([read("meminfo"), ...this.options.bots().map(async bot =>
      ({ ...bot, bytes: parseProcessMemory(await read(`${bot.pid}/status`)) ?? 0 }))]);
    const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

    const running = new Set(accounts.map(account => account.pid));
    for (const pid of this.over.keys()) if (!running.has(pid)) this.over.delete(pid);
    for (const account of accounts) {
      if (account.bytes <= ACCOUNT_LIMIT_BYTES) { this.over.delete(account.pid); continue; }
      const count = (this.over.get(account.pid) ?? 0) + 1;
      this.over.set(account.pid, count);
      if (count < CONFIRMATIONS) continue;
      this.over.delete(account.pid);
      this.options.recycle(account.id, `Dieser Account braucht ungewöhnlich viel Arbeitsspeicher (${megabytes(account.bytes)}) und wird kurz neu gestartet`);
    }

    const memory = parseMemory(meminfo);
    if (!memory || memory.usedBytes / memory.totalBytes < 1 - LOW_MEMORY_SHARE) { this.low = 0; return; }
    if (++this.low < CONFIRMATIONS || this.clock() - this.relievedAt < RELIEF_PAUSE_MS) return;
    const largest = accounts.filter(account => account.bytes >= LOW_MEMORY_MIN_ACCOUNT_BYTES).sort((a, b) => b.bytes - a.bytes)[0];
    logger.warn({ usedBytes: memory.usedBytes, totalBytes: memory.totalBytes, accountId: largest?.id }, "Memory almost exhausted");
    if (!largest) return;
    if (this.options.recycle(largest.id, `Der Arbeitsspeicher des Raspberry Pi ist fast voll; der größte Account (${megabytes(largest.bytes)}) wird kurz neu gestartet`)) {
      this.relievedAt = this.clock(); this.low = 0;
    }
  }
}
