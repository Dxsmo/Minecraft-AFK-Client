import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logging/logger.js";
import { wallClock } from "../minecraft/autoPay.js";

const CHECK_EVERY_MS = 10 * 60_000;
const RETRY_AFTER_MS = 60 * 60_000;
/** 04:30 German time: far away from Auto Pay at midnight and hardly anyone is online. */
const DUE_AT_MS = (4 * 60 + 30) * 60_000;
const DAY_MS = 86_400_000;
const NAME = /^afk-backup-\d{8}-\d{6}\.tar\.gz$/;
const WORKING = ".working-";

/** Runs in its own process: a consistent copy while the website keeps writing. */
const SNAPSHOT = `const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=60000");
db.prepare("VACUUM INTO ?").run(process.argv[2]);
db.close();`;

export type Backup = { name: string; createdAt: string; sizeBytes: number };
type Options = { dataDir: string; backupDir: string; database: string; envFile: string; keep?: number; clock?: () => number };

function run(command: string, args: string[], accept: number[] = [0]): Promise<void> {
  return new Promise((resolve, reject) => {
    // Lowest priority: a backup must never slow down the accounts.
    const child = spawn("nice", ["-n", "19", command, ...args], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    let errors = "";
    child.stderr.on("data", (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2000); });
    child.once("error", reject);
    child.once("close", code => accept.includes(code ?? -1) ? resolve() : reject(new Error(errors.trim().split("\n").at(-1) || `${path.basename(command)} ended with code ${code}`)));
  });
}

/**
 * Nightly backup of everything that cannot be recreated: database, Microsoft
 * sign-ins and .env. The archive holds the contents of the data directory, so
 * scripts/restore-backup.sh can unpack it as it is.
 */
export class BackupService {
  private readonly keep: number;
  private readonly clock: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active: Promise<Backup> | null = null;
  private failure: { at: number; message: string } | null = null;

  constructor(private readonly options: Options) {
    this.keep = options.keep ?? 7;
    this.clock = options.clock ?? Date.now;
  }

  start(): void {
    this.timer ??= setInterval(() => void this.check().catch(() => {}), CHECK_EVERY_MS);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Newest first. */
  async list(): Promise<Backup[]> {
    const names = (await readdir(this.options.backupDir).catch(() => [])).filter(name => NAME.test(name));
    const backups = await Promise.all(names.map(async name => {
      const info = await stat(path.join(this.options.backupDir, name)).catch(() => null);
      return info ? [{ name, createdAt: info.mtime.toISOString(), sizeBytes: info.size }] : [];
    }));
    return backups.flat().sort((a, b) => b.name.localeCompare(a.name));
  }

  /** The file behind a listed name, or null. Names are matched, never joined blindly. */
  async file(name: string): Promise<{ path: string; sizeBytes: number } | null> {
    const backup = (await this.list()).find(entry => entry.name === name);
    return backup ? { path: path.join(this.options.backupDir, backup.name), sizeBytes: backup.sizeBytes } : null;
  }

  async status() {
    const [backups, data, target] = await Promise.all([this.list(), stat(this.options.dataDir).catch(() => null), stat(this.options.backupDir).catch(() => null)]);
    return { backups, keep: this.keep, running: this.active !== null, error: this.failure?.message ?? null,
      /** A backup next to the original does not survive a broken disk. */
      sameDisk: !!data && !!target && data.dev === target.dev };
  }

  /** The latest 04:30 that has passed; a Pi that was off then catches up. */
  private lastDue(now: number): number {
    const local = wallClock(now);
    const due = Math.floor((local - DUE_AT_MS) / DAY_MS) * DAY_MS + DUE_AT_MS;
    return now - (local - due);
  }

  async check(): Promise<void> {
    const now = this.clock();
    if (this.active || (this.failure && now - this.failure.at < RETRY_AFTER_MS)) return;
    const latest = (await this.list())[0];
    if (latest && Date.parse(latest.createdAt) >= this.lastDue(now)) return;
    await this.create();
  }

  /** One backup at a time; a second request joins the running one. */
  create(): Promise<Backup> {
    this.active ??= this.build().then(backup => {
      this.failure = null;
      logger.info({ name: backup.name, sizeBytes: backup.sizeBytes }, "Backup created");
      return backup;
    }, err => {
      this.failure = { at: this.clock(), message: err instanceof Error ? err.message : String(err) };
      logger.error({ err }, "Backup failed");
      throw err;
    }).finally(() => { this.active = null; });
    return this.active;
  }

  private async build(): Promise<Backup> {
    const { dataDir, backupDir, database, envFile } = this.options;
    await mkdir(backupDir, { recursive: true });
    for (const entry of await readdir(backupDir)) if (entry.startsWith(WORKING)) await rm(path.join(backupDir, entry), { recursive: true, force: true });
    const [{ size }, disk] = await Promise.all([stat(database), statfs(backupDir)]);
    if (disk.bavail * disk.bsize < size * 2 + 100 * 1024 * 1024) throw new Error("Not enough free space for a backup");

    const working = await mkdtemp(path.join(backupDir, WORKING));
    try {
      const databaseName = path.basename(database);
      await run(process.execPath, ["-e", SNAPSHOT, database, path.join(working, databaseName)]);
      const extra = await copyFile(envFile, path.join(working, "stack.env")).then(() => ["stack.env"], () => []);
      // The live database files are replaced by the snapshot above.
      const rest = (await readdir(dataDir)).filter(entry => !entry.startsWith(databaseName) && path.join(dataDir, entry) !== backupDir);
      const archive = path.join(working, "backup.tar.gz");
      // 1: a file changed while it was read (a sign-in being refreshed); the archive is complete.
      await run("tar", ["-czf", archive, "-C", working, databaseName, ...extra, ...(rest.length ? ["-C", dataDir, "--", ...rest] : [])], [0, 1]);
      await run("gzip", ["-t", archive]);
      await chmod(archive, 0o600); // Contains the sign-ins of every account.
      const stamp = new Date(wallClock(this.clock())).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      const name = `afk-backup-${stamp}.tar.gz`;
      await rename(archive, path.join(backupDir, name));
      const backups = await this.list();
      for (const old of backups.slice(this.keep)) await rm(path.join(backupDir, old.name), { force: true });
      return backups.find(backup => backup.name === name)!;
    } finally { await rm(working, { recursive: true, force: true }); }
  }
}
