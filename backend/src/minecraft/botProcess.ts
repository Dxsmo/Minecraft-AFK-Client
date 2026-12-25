import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import os from "node:os";
import { writeFile } from "node:fs/promises";
import { reserveStartup } from "./startupGate.js";

export type BotProcess = BotProcessController;

/** Admission happens before creating an OS process, so a reconnect wave does
 * not load every protocol/physics engine at once. Each account still has its
 * own failure boundary after admission. */
class BotProcessController extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private abort = new AbortController();
  private child?: ChildProcessWithoutNullStreams;
  private first = true;
  private finished = false;
  private buffer = "";
  private queued: string[] = [];

  /** Operating system process of this account, while it runs. */
  get pid(): number | undefined { return this.finished ? undefined : this.child?.pid; }

  constructor(private edition: "JAVA" | "BEDROCK") {
    super();
    this.stdin = new Writable({ write: (chunk, _encoding, callback) => {
      try {
        this.buffer += chunk.toString();
        if (this.buffer.length > 1_048_576) throw new Error("Bot command exceeds input limit");
        let end: number;
        while ((end = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
          if (!line.trim() || this.finished) continue;
          const command = JSON.parse(line);
          if (command.type === "disconnect") { this.kill(); continue; }
          if (this.first) {
            this.first = false;
            void this.start(command).catch(error => {
              if (!this.finished) {
                this.stdout.write(JSON.stringify({ type: "connection_failed", error: error instanceof Error ? error.message : String(error) }) + "\n");
                this.finish(1, null);
              }
            });
          }
          this.queued.push(line + "\n"); this.flush();
          if (this.queued.length > 128) throw new Error("Bot command queue is full");
        }
        callback();
      } catch (error) { callback(error instanceof Error ? error : new Error(String(error))); }
    } });
    this.stdin.on("finish", () => this.kill());
  }

  private async start(config: { host: string; port: number }): Promise<void> {
    const release = await reserveStartup(`${this.edition}:${config.host.toLowerCase()}:${config.port}`, this.abort.signal);
    if (this.abort.signal.aborted) { release(); return; }
    try {
      const child = this.child = spawnBotProcess(this.edition);
      child.stdout.pipe(this.stdout, { end: false }); child.stderr.pipe(this.stderr, { end: false });
      deprioritize(child.pid);
      // Watch the output only until this account no longer blocks the next start.
      let tail = "";
      const watch = (chunk: Buffer) => {
        tail += chunk.toString();
        if (!/"type":"(?:spawn|msa_code)"/.test(tail)) { tail = tail.slice(-64); return; }
        child.stdout.off("data", watch); release();
      };
      child.stdout.on("data", watch);
      child.stdin.on("error", error => { if (!this.finished) this.stdin.emit("error", error); });
      child.once("error", error => { release(); this.emit("error", error); });
      child.once("close", (code, signal) => { release(); this.finish(code, signal); });
      this.flush();
    } catch (error) { release(); throw error; }
  }

  private flush(): void {
    if (this.child?.stdin.writable) for (const line of this.queued.splice(0)) this.child.stdin.write(line);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.finished) return false;
    this.killed = true; this.abort.abort();
    if (this.child) return this.child.kill(signal);
    this.finish(null, signal); return true;
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return;
    this.finished = true; this.abort.abort(); this.queued.length = 0; this.buffer = "";
    this.exitCode = code; this.signalCode = signal;
    this.stdin.destroy(); this.stdout.end(); this.stderr.end();
    queueMicrotask(() => { this.emit("exit", code, signal); this.emit("close", code, signal); });
  }
}

/** Accounts share what the website leaves over: under full load the login and
 * the dashboard still answer, and if memory runs out the system ends one
 * account (it reconnects by itself) instead of the backend. */
function deprioritize(pid: number | undefined): void {
  if (!pid) return;
  try { os.setPriority(pid, 10); } catch { /* Not permitted on this host. */ }
  if (process.platform === "linux") writeFile(`/proc/${pid}/oom_score_adj`, "500").catch(() => {});
}

/** Upper bound for a bot's JavaScript memory; a healthy one needs well below 200 MB. */
const BOT_HEAP_LIMIT = "--max-old-space-size=512";

/** Native RakNet failures and Java protocol errors are isolated per account.
 * Launch the matching source entry in development and compiled JS in Docker. */
function spawnBotProcess(edition: "JAVA" | "BEDROCK"): ChildProcessWithoutNullStreams {
  const development = import.meta.url.endsWith(".ts");
  const engine = edition === "BEDROCK" ? "bedrock-bot" : "mineflayer-bot";
  const entry = fileURLToPath(new URL(`../${engine}/index.${development ? "ts" : "js"}`, import.meta.url));
  const args = [BOT_HEAP_LIMIT, ...(development ? ["--import", createRequire(import.meta.url).resolve("tsx/esm"), entry] : [entry])];
  return spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, DEBUG: "" } });
}

export const createBotProcess = (edition: "JAVA" | "BEDROCK"): BotProcess => new BotProcessController(edition);
