import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BackupService } from "../../src/system/backup.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
let root: string, dataDir: string, backupDir: string, now: number, live: any;
const make = () => new BackupService({ dataDir, backupDir, database: path.join(dataDir, "afk.db"), envFile: path.join(root, "stack.env"), keep: 3, clock: () => now });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "afk-backup-")); dataDir = path.join(root, "data"); backupDir = path.join(root, "backups");
  now = Date.parse("2026-12-26T10:00:00Z");
  await mkdir(path.join(dataDir, "mc-auth-cache/acc"), { recursive: true });
  await writeFile(path.join(dataDir, "mc-auth-cache/acc/token.json"), "secret-token");
  await writeFile(path.join(root, "stack.env"), "SESSION_SECRET=abc");
  live = new DatabaseSync(path.join(dataDir, "afk.db"));
  live.exec("PRAGMA journal_mode=WAL; CREATE TABLE Note(text TEXT); INSERT INTO Note VALUES ('only in the WAL')");
});
afterEach(async () => { live.close(); await rm(root, { recursive: true, force: true }); });

it("packs a consistent database, the sign-ins and .env while the database is open", async () => {
  const service = make(), backup = await service.create();
  expect(backup.name).toBe("afk-backup-20261226-110000.tar.gz"); // German time
  const file = (await service.file(backup.name))!, target = path.join(root, "restored");
  expect((await stat(file.path)).mode & 0o777).toBe(0o600);
  await mkdir(target); execFileSync("tar", ["-xzf", file.path, "-C", target]);
  expect((await readdir(target)).sort()).toEqual(["afk.db", "mc-auth-cache", "stack.env"]);
  expect(await readFile(path.join(target, "mc-auth-cache/acc/token.json"), "utf8")).toBe("secret-token");
  const copy = new DatabaseSync(path.join(target, "afk.db"));
  expect(copy.prepare("SELECT text FROM Note").get()).toEqual({ text: "only in the WAL" });
  copy.close();
  expect(await readdir(backupDir)).toEqual([backup.name]);
  expect(await service.status()).toMatchObject({ running: false, error: null, sameDisk: true, keep: 3 });
});

it("runs once per night at 04:30, catches up, and keeps only the latest ones", async () => {
  const service = make();
  const names = async () => (await service.list()).map(entry => entry.name);
  const check = async (iso: string) => {
    now = Date.parse(iso); const before = await names(); await service.check();
    // Files get the real clock's date; the test runs on its own.
    for (const name of await names()) if (!before.includes(name)) await utimes(path.join(backupDir, name), now / 1000, now / 1000);
    return (await names()).length;
  };
  expect(await check("2026-12-26T10:00:00Z")).toBe(1); // none yet
  expect(await check("2026-12-26T22:00:00Z")).toBe(1);
  expect(await check("2026-12-27T03:29:00Z")).toBe(1);
  expect(await check("2026-12-27T03:31:00Z")).toBe(2);
  expect(await check("2026-12-27T03:41:00Z")).toBe(2);
  expect(await check("2026-12-29T12:00:00Z")).toBe(3); // was off at 04:30
  expect(await check("2026-12-30T04:00:00Z")).toBe(3);
  expect(await names()).toEqual(["afk-backup-20261230-050000.tar.gz", "afk-backup-20261229-130000.tar.gz", "afk-backup-20261227-043100.tar.gz"]);
});

it("reports a failure, leaves nothing half-finished and never serves other files", async () => {
  const service = new BackupService({ dataDir, backupDir, database: path.join(dataDir, "missing.db"), envFile: "", clock: () => now });
  await expect(service.create()).rejects.toThrow();
  expect((await service.status()).error).toContain("missing.db");
  expect(await readdir(backupDir)).toEqual([]);
  await service.check(); // waits an hour before the next attempt
  await writeFile(path.join(backupDir, "other.txt"), "x");
  for (const name of ["other.txt", "../data/afk.db", "afk-backup-20261226-110000.tar.gz"]) expect(await service.file(name)).toBeNull();
});
