/** Pure parsers for Linux /proc text. Unknown or missing data yields null, never a guess. */

export type CpuTimes = { idle: number; total: number };

/** First entry is all cores together ("cpu"), the rest one per core. */
export function parseCpuTimes(stat: string): CpuTimes[] {
  return stat.split("\n").filter(line => /^cpu\d* /.test(line)).map(line => {
    // user nice system idle iowait irq softirq steal (guest is already part of user)
    const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
    return { idle: (values[3] ?? 0) + (values[4] ?? 0), total: values.reduce((sum, value) => sum + value, 0) };
  });
}

/** Busy share between two readings in percent, or null when no time passed. */
export function cpuPercent(before: CpuTimes | undefined, after: CpuTimes | undefined): number | null {
  if (!before || !after) return null;
  const total = after.total - before.total;
  if (total <= 0) return null;
  return Math.min(100, Math.max(0, 100 * (1 - (after.idle - before.idle) / total)));
}

export type Memory = { totalBytes: number; usedBytes: number; swapTotalBytes: number; swapUsedBytes: number };

/** "Used" excludes caches the kernel frees on demand (MemAvailable). */
export function parseMemory(meminfo: string): Memory | null {
  const value = (key: string) => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(meminfo);
    return match ? Number(match[1]) * 1024 : null;
  };
  const total = value("MemTotal"), available = value("MemAvailable");
  if (total === null || available === null) return null;
  const swapTotal = value("SwapTotal") ?? 0;
  return { totalBytes: total, usedBytes: total - available, swapTotalBytes: swapTotal, swapUsedBytes: swapTotal - (value("SwapFree") ?? swapTotal) };
}

export type Bytes = { readBytes: number; writeBytes: number };

/** Whole disks only: partitions, loop and RAM devices would count twice. */
export function parseDiskBytes(diskstats: string): Bytes {
  const sum = { readBytes: 0, writeBytes: 0 };
  for (const line of diskstats.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (!/^(?:mmcblk\d+|nvme\d+n\d+|sd[a-z]+|vd[a-z]+)$/.test(fields[2] ?? "")) continue;
    sum.readBytes += Number(fields[5]) * 512;
    sum.writeBytes += Number(fields[9]) * 512;
  }
  return sum;
}

/** Process CPU ticks (user + system) from /proc/<pid>/stat. */
export function parseProcessTicks(stat: string): number | null {
  // The command name may contain spaces and brackets; fields start after the last ")".
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
  const ticks = Number(fields[11]) + Number(fields[12]);
  return Number.isFinite(ticks) ? ticks : null;
}

/** Resident memory from /proc/<pid>/status. In kB, so independent of the page size (16 kB on a Pi 5). */
export function parseProcessMemory(status: string): number | null {
  const match = /^VmRSS:\s+(\d+) kB/m.exec(status);
  return match ? Number(match[1]) * 1024 : null;
}

/** "Raspberry Pi 5 Model B Rev 1.0" */
export function parseBoardModel(cpuinfo: string): string | null {
  return /^Model\s*:\s*(.+)$/m.exec(cpuinfo)?.[1].trim() || null;
}
