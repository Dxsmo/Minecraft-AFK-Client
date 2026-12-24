import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SystemMonitor } from "../../src/system/monitor.js";
import { parseBoardModel, parseDiskBytes, parseMemory, parseProcessTicks } from "../../src/system/procfs.js";

let root: string, now: number;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "afk-monitor-")); now = 1_000_000; });
afterEach(() => rm(root, { recursive: true, force: true }));
async function put(file: string, text: string) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}
const processStat = (ticks: number) => `77 (node (bot) x) S 1 77 77 0 -1 4194560 100 0 0 0 ${ticks - 10} 10 0 0 20 0 11 0 100 1000000 5000 184467440737`;

/** Files as a Raspberry Pi 5 shows them; `step` advances every counter. */
async function pi(step: number, bot = 77) {
  await put("proc/stat", ["cpu ", "cpu0", "cpu1"].map((name, i) => `${name} ${100 + (i === 2 ? 0 : 50 * step) * (i ? 1 : 1)} 0 0 ${1000 + (i === 0 ? 150 : i === 1 ? 50 : 100) * step} 0 0 0 0 0 0`).join("\n") + "\nintr 5\n");
  await put("proc/meminfo", "MemTotal:        8000000 kB\nMemFree:          500000 kB\nMemAvailable:    6000000 kB\nSwapTotal:        200000 kB\nSwapFree:         150000 kB\n");
  await put("proc/loadavg", "1.25 0.80 0.50 2/300 999\n");
  await put("proc/uptime", "86400.12 300000.00\n");
  await put("proc/cpuinfo", "processor\t: 0\n\nRevision\t: c04170\nModel\t\t: Raspberry Pi 5 Model B Rev 1.0\n");
  await put("proc/diskstats", ` 179 0 mmcblk0 10 0 ${1000 + 2000 * step} 0 5 0 ${500 + 4000 * step} 0 0 0 0\n 179 1 mmcblk0p1 10 0 999999 0 5 0 999999 0 0 0 0\n 7 0 loop0 1 0 999999 0 0 0 0 0 0 0 0\n`);
  for (const pid of [process.pid, bot]) {
    await put(`proc/${pid}/stat`, processStat(1000 + (pid === bot ? 200 : 20) * step));
    await put(`proc/${pid}/status`, `Name:\tnode\nVmRSS:\t  ${pid === bot ? 150_000 : 90_000} kB\n`);
  }
  await put("sys/class/thermal/thermal_zone0/temp", "54321\n");
  await put("sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq", "2400000\n");
  await put("sys/class/hwmon/hwmon1/name", "pwmfan\n"); await put("sys/class/hwmon/hwmon1/fan1_input", "3120\n");
  await put("sys/class/hwmon/hwmon2/name", "rpi_volt\n"); await put("sys/class/hwmon/hwmon2/in0_lcrit_alarm", "1\n");
  await put("host/class/net/eth0/statistics/rx_bytes", `${5000 + 40_000 * step}\n`); await put("host/class/net/eth0/statistics/tx_bytes", `${100 + 20_000 * step}\n`);
  await put("host/class/net/docker0/statistics/rx_bytes", "999999999\n"); await put("host/class/net/docker0/statistics/tx_bytes", "999999999\n");
}
const monitor = (bots = [{ id: "acc", name: "Bot_01", edition: "JAVA", pid: 77 }], sleep = async () => {}) => new SystemMonitor({
  proc: path.join(root, "proc"), sys: path.join(root, "sys"), hostSys: path.join(root, "host"), dataDir: root, bots: () => bots, clock: () => now, sleep });

it("reports the Pi's load, rates since the last reading and the share of every account", async () => {
  await pi(0);
  const subject = monitor();
  await subject.snapshot();
  await pi(1); now += 2000;
  const snapshot = await subject.snapshot();
  expect(snapshot).toMatchObject({
    model: "Raspberry Pi 5 Model B Rev 1.0", uptimeSeconds: 86400.12,
    cpu: { percent: 25, cores: [50, 0], loadAverage: [1.25, 0.8, 0.5], frequencyMhz: 2400 },
    memory: { totalBytes: 8_192_000_000, usedBytes: 2_048_000_000, swapUsedBytes: 51_200_000 },
    temperatureCelsius: 54.321, fanRpm: 3120, undervoltage: true,
    disk: { readBytesPerSecond: 512_000, writeBytesPerSecond: 1_024_000 },
    network: { receiveBytesPerSecond: 20_000, sendBytesPerSecond: 10_000 },
  });
  // 200 ticks in 2 s on 2 cores = half of the whole Pi. Memory never depends on the 16 kB pages of a Pi 5.
  expect(snapshot.processes).toEqual([
    { id: null, name: "Website & Steuerung", edition: null, cpuPercent: 5, memoryBytes: 92_160_000 },
    { id: "acc", name: "Bot_01", edition: "JAVA", cpuPercent: 50, memoryBytes: 153_600_000 },
  ]);
  expect(snapshot.storage!.totalBytes).toBeGreaterThan(snapshot.storage!.usedBytes);
});

it("shares one reading between viewers and takes two quick ones when the last is stale", async () => {
  await pi(0);
  let sleeps = 0;
  const subject = monitor(undefined, async () => { sleeps++; await pi(1); now += 300; });
  const [first, second] = await Promise.all([subject.snapshot(), subject.snapshot()]);
  expect(second).toBe(first); expect(first.cpu.percent).toBe(25); expect(sleeps).toBe(1);
  now += 60_000; await pi(0);
  await subject.snapshot(); expect(sleeps).toBe(2);
});

it("leaves out what the system does not offer instead of inventing values", async () => {
  await put("proc/stat", "cpu  1 0 0 1 0 0 0 0\n");
  const snapshot = await monitor([{ id: "gone", name: "Gone", edition: "JAVA", pid: 4711 }]).snapshot();
  expect(snapshot).toMatchObject({ model: null, cpu: { percent: null, cores: [], frequencyMhz: null }, memory: null, temperatureCelsius: null,
    fanRpm: null, undervoltage: null, disk: null, network: null, processes: [] });
});

it("keeps one hour of history", async () => {
  await pi(0);
  const subject = monitor();
  await subject.recordHistory(); expect(subject.history()).toEqual([]);
  await pi(1); now += 10_000; await subject.recordHistory();
  expect(subject.history()).toEqual([{ at: now, cpu: 25, memory: 25, temperature: 54.321 }]);
  for (let i = 0; i < 400; i++) { now += 10_000; await subject.recordHistory(); }
  expect(subject.history()).toHaveLength(360);
});

it("parses unusual input safely", () => {
  expect(parseMemory("")).toBeNull(); expect(parseProcessTicks("broken")).toBeNull(); expect(parseBoardModel("processor: 0")).toBeNull();
  expect(parseDiskBytes(" 259 0 nvme0n1 1 0 2 0 1 0 4 0 0 0 0\n 259 1 nvme0n1p1 1 0 2 0 1 0 4 0 0 0 0\n 8 0 sda 1 0 2 0 1 0 0 0 0 0 0")).toEqual({ readBytes: 2048, writeBytes: 2048 });
});
