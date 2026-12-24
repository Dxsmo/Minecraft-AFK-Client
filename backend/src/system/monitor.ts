import os from "node:os";
import path from "node:path";
import { readdir, readFile, statfs } from "node:fs/promises";
import { cpuPercent, parseCpuTimes, parseDiskBytes, parseMemory, parseProcessMemory, parseProcessTicks, parseBoardModel, type Bytes, type CpuTimes, type Memory } from "./procfs.js";

/** Linux reports process times in 1/100 s on every platform. */
const TICKS_PER_SECOND = 100;
/** The live view reads at most once per second, however many admins watch. */
const LIVE_MIN_MS = 1000;
/** A previous reading older than this no longer describes "now". */
const LIVE_MAX_AGE_MS = 15_000;
const FIRST_SAMPLE_MS = 300;
const HISTORY_EVERY_MS = 10_000;
const HISTORY_POINTS = 360; // one hour

export type BotProcessInfo = { id: string; name: string; edition: string; pid: number };
/** `cpuPercent` is the share of the whole Pi (all cores), so rows add up to the total. */
export type ProcessUsage = { id: string | null; name: string; edition: string | null; cpuPercent: number | null; memoryBytes: number };
export type HistoryPoint = { at: number; cpu: number | null; memory: number | null; temperature: number | null };
export type SystemSnapshot = {
  at: number; model: string | null; uptimeSeconds: number;
  cpu: { percent: number | null; cores: (number | null)[]; loadAverage: number[]; frequencyMhz: number | null };
  memory: Memory | null;
  temperatureCelsius: number | null; fanRpm: number | null; undervoltage: boolean | null;
  storage: { totalBytes: number; usedBytes: number } | null;
  disk: { readBytesPerSecond: number; writeBytesPerSecond: number } | null;
  /** null when the host's /sys is not mounted (see docker-compose.yml). */
  network: { receiveBytesPerSecond: number; sendBytesPerSecond: number } | null;
  processes: ProcessUsage[];
};
type Reading = { at: number; cpu: CpuTimes[]; disk: Bytes | null; network: { receive: number; send: number } | null; processes: Map<number, { ticks: number; memoryBytes: number }> };

type Options = { proc?: string; sys?: string; hostSys?: string; dataDir: string; bots: () => BotProcessInfo[]; clock?: () => number;
  sleep?: (ms: number) => Promise<void> };

const read = (file: string) => readFile(file, "utf8").catch(() => null);
const readNumber = async (file: string) => {
  const text = await read(file);
  const value = text === null || !text.trim() ? NaN : Number(text);
  return Number.isFinite(value) ? value : null;
};

/**
 * Load of the whole Raspberry Pi, read from /proc and /sys (no extra agent).
 * A container shares both with its host, so CPU, memory, temperature and disk
 * are the Pi's own values; only the network needs the host's /sys mounted.
 */
export class SystemMonitor {
  private readonly proc: string;
  private readonly sys: string;
  private readonly hostSys: string;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private last: Reading | null = null;
  private live: { at: number; snapshot: Promise<SystemSnapshot> } | null = null;
  private historyBase: CpuTimes[] | null = null;
  private readonly points: HistoryPoint[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private model: string | null | undefined;

  constructor(private readonly options: Options) {
    this.proc = options.proc ?? "/proc";
    this.sys = options.sys ?? "/sys";
    this.hostSys = options.hostSys ?? "/host/sys";
    this.clock = options.clock ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /** Records the one-hour history. Three small reads every ten seconds. */
  start(): void {
    if (this.timer) return;
    void this.recordHistory();
    this.timer = setInterval(() => void this.recordHistory(), HISTORY_EVERY_MS);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  history(): HistoryPoint[] { return [...this.points]; }

  async recordHistory(): Promise<void> {
    const [stat, meminfo, temperature] = await Promise.all([read(`${this.proc}/stat`), read(`${this.proc}/meminfo`), this.temperature()]);
    const cpu = parseCpuTimes(stat ?? ""), memory = parseMemory(meminfo ?? "");
    const percent = cpuPercent(this.historyBase?.[0], cpu[0]);
    const first = this.historyBase === null;
    this.historyBase = cpu;
    if (first) return; // CPU load needs two readings.
    this.points.push({ at: this.clock(), cpu: percent, memory: memory && 100 * memory.usedBytes / memory.totalBytes, temperature });
    if (this.points.length > HISTORY_POINTS) this.points.shift();
  }

  snapshot(): Promise<SystemSnapshot> {
    const now = this.clock();
    if (this.live && now - this.live.at < LIVE_MIN_MS) return this.live.snapshot;
    const entry = { at: now, snapshot: this.collect() };
    this.live = entry;
    entry.snapshot.catch(() => { if (this.live === entry) this.live = null; });
    return entry.snapshot;
  }

  private async collect(): Promise<SystemSnapshot> {
    const bots = this.options.bots();
    const pids = [process.pid, ...bots.map(bot => bot.pid)];
    let before = this.last;
    if (!before || this.clock() - before.at > LIVE_MAX_AGE_MS) {
      before = await this.reading(pids);
      await this.sleep(FIRST_SAMPLE_MS);
    }
    const [after, meminfo, loadavg, uptime, temperature, frequency, sensors, storage, model] = await Promise.all([
      this.reading(pids), read(`${this.proc}/meminfo`), read(`${this.proc}/loadavg`), read(`${this.proc}/uptime`), this.temperature(),
      readNumber(`${this.sys}/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq`), this.sensors(),
      statfs(this.options.dataDir).catch(() => null), this.boardModel(),
    ]);
    this.last = after;
    const seconds = Math.max(0.001, (after.at - before.at) / 1000);
    const rate = (now: number, then: number) => Math.max(0, (now - then) / seconds);
    const usage = (pid: number): Pick<ProcessUsage, "cpuPercent" | "memoryBytes"> | null => {
      const current = after.processes.get(pid), previous = before.processes.get(pid);
      if (!current) return null;
      const cores = Math.max(1, after.cpu.length - 1);
      return { memoryBytes: current.memoryBytes,
        cpuPercent: previous ? Math.max(0, 100 * (current.ticks - previous.ticks) / TICKS_PER_SECOND / seconds / cores) : null };
    };
    const processes: ProcessUsage[] = [];
    const own = usage(process.pid);
    if (own) processes.push({ id: null, name: "Website & Steuerung", edition: null, ...own });
    for (const bot of bots) {
      const entry = usage(bot.pid);
      if (entry) processes.push({ id: bot.id, name: bot.name, edition: bot.edition, ...entry });
    }
    return {
      at: after.at, model, uptimeSeconds: Number(uptime?.split(" ")[0]) || os.uptime(),
      cpu: { percent: cpuPercent(before.cpu[0], after.cpu[0]), cores: after.cpu.slice(1).map((core, index) => cpuPercent(before.cpu[index + 1], core)),
        loadAverage: (loadavg ?? "").split(" ").slice(0, 3).map(Number).filter(Number.isFinite), frequencyMhz: frequency && Math.round(frequency / 1000) },
      memory: parseMemory(meminfo ?? ""), temperatureCelsius: temperature, ...sensors,
      // Like `df`: blocks reserved for root count neither as used nor as free.
      storage: storage && { totalBytes: (storage.blocks - storage.bfree + storage.bavail) * storage.bsize, usedBytes: (storage.blocks - storage.bfree) * storage.bsize },
      disk: before.disk && after.disk && { readBytesPerSecond: rate(after.disk.readBytes, before.disk.readBytes), writeBytesPerSecond: rate(after.disk.writeBytes, before.disk.writeBytes) },
      network: before.network && after.network && { receiveBytesPerSecond: rate(after.network.receive, before.network.receive), sendBytesPerSecond: rate(after.network.send, before.network.send) },
      processes,
    };
  }

  private async reading(pids: number[]): Promise<Reading> {
    const at = this.clock();
    const [stat, diskstats, network, ...stats] = await Promise.all([read(`${this.proc}/stat`), read(`${this.proc}/diskstats`), this.networkBytes(),
      ...pids.map(pid => Promise.all([read(`${this.proc}/${pid}/stat`), read(`${this.proc}/${pid}/status`)]))]);
    const processes: Reading["processes"] = new Map();
    stats.forEach(([times, status], index) => {
      const ticks = parseProcessTicks(times ?? ""), memoryBytes = parseProcessMemory(status ?? "");
      if (ticks !== null && memoryBytes !== null) processes.set(pids[index], { ticks, memoryBytes });
    });
    return { at, cpu: parseCpuTimes(stat ?? ""), disk: diskstats === null ? null : parseDiskBytes(diskstats), network, processes };
  }

  /** Physical interfaces of the host (cable, WLAN); Docker's own bridges would count twice. */
  private async networkBytes(): Promise<Reading["network"]> {
    const root = `${this.hostSys}/class/net`;
    const names = (await readdir(root).catch(() => [])).filter(name => /^(?:eth|en|wl)/.test(name));
    if (!names.length) return null;
    const values = await Promise.all(names.map(name => Promise.all([
      readNumber(`${root}/${name}/statistics/rx_bytes`), readNumber(`${root}/${name}/statistics/tx_bytes`)])));
    return { receive: values.reduce((sum, [rx]) => sum + (rx ?? 0), 0), send: values.reduce((sum, [, tx]) => sum + (tx ?? 0), 0) };
  }

  private async temperature(): Promise<number | null> {
    const milli = await readNumber(`${this.sys}/class/thermal/thermal_zone0/temp`);
    return milli === null ? null : milli / 1000;
  }

  /** Fan speed and the Pi firmware's low-voltage alarm, where the board has them. */
  private async sensors(): Promise<{ fanRpm: number | null; undervoltage: boolean | null }> {
    const root = `${this.sys}/class/hwmon`;
    let fanRpm: number | null = null, undervoltage: boolean | null = null;
    for (const entry of await readdir(root).catch(() => [])) {
      const name = (await read(path.join(root, entry, "name")))?.trim();
      if (name === "pwmfan") fanRpm = await readNumber(path.join(root, entry, "fan1_input"));
      if (name === "rpi_volt") { const alarm = await readNumber(path.join(root, entry, "in0_lcrit_alarm")); undervoltage = alarm === null ? null : alarm !== 0; }
    }
    return { fanRpm, undervoltage };
  }

  private async boardModel(): Promise<string | null> {
    this.model ??= parseBoardModel(await read(`${this.proc}/cpuinfo`) ?? "");
    return this.model;
  }
}
