import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryGuard } from "../../src/system/memoryGuard.js";

let proc: string, now: number;
beforeEach(async () => { proc = await mkdtemp(path.join(os.tmpdir(), "afk-guard-")); now = 0; });
afterEach(() => rm(proc, { recursive: true, force: true }));
const free = (megabytes: number) => writeFile(path.join(proc, "meminfo"), `MemTotal: 4096000 kB\nMemFree: 1000 kB\nMemAvailable: ${megabytes * 1024} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`);
async function uses(pid: number, megabytes: number) {
  await mkdir(path.join(proc, String(pid)), { recursive: true });
  await writeFile(path.join(proc, String(pid), "status"), `Name:\tnode\nVmRSS:\t${megabytes * 1024} kB\n`);
}
const bots = [{ id: "small", name: "A", edition: "JAVA", pid: 1 }, { id: "big", name: "B", edition: "BEDROCK", pid: 2 }];
function guard() {
  const recycle = vi.fn((_id: string, _reason: string) => true);
  return { recycle, guard: new MemoryGuard({ bots: () => bots, recycle, proc, clock: () => now }) };
}

it("restarts only the account that keeps growing, not after a single spike", async () => {
  await free(2000); await uses(1, 200); await uses(2, 900);
  const { recycle, guard: memory } = guard();
  await memory.check(); expect(recycle).not.toHaveBeenCalled();
  await uses(2, 300); await memory.check();
  await uses(2, 900); await memory.check(); expect(recycle).not.toHaveBeenCalled();
  await memory.check();
  expect(recycle.mock.calls).toEqual([["big", expect.stringContaining("900 MB")]]);
});

it("frees the largest account when the Pi runs out of memory, at most once per five minutes", async () => {
  await free(100); await uses(1, 210); await uses(2, 400);
  const { recycle, guard: memory } = guard();
  await memory.check(); await memory.check();
  expect(recycle.mock.calls).toEqual([["big", expect.stringContaining("fast voll")]]);
  for (let i = 0; i < 5; i++) await memory.check();
  expect(recycle).toHaveBeenCalledTimes(1);
  now = 6 * 60_000; await memory.check();
  expect(recycle).toHaveBeenCalledTimes(2);
});

it("leaves healthy accounts alone, also where the system shows no memory values", async () => {
  await uses(1, 210); await uses(2, 400);
  const { recycle, guard: memory } = guard();
  for (let i = 0; i < 3; i++) await memory.check();
  await free(1500);
  for (let i = 0; i < 3; i++) await memory.check();
  await free(50); await uses(1, 120); await uses(2, 130);
  for (let i = 0; i < 3; i++) await memory.check();
  expect(recycle).not.toHaveBeenCalled();
});
