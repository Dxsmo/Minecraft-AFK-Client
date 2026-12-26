import { TPA_NAME } from "./quickActions.js";

/** The bots prepare (finish a sale, close menus) this long before midnight. */
export const AUTO_PAY_LEAD_MS = 3000;
/** A wake-up later than this (host asleep, clock corrected) skips the day. */
const MAX_LATE_MS = 5000;
const MAX_SLEEP_MS = 60_000;
const DAY_MS = 86_400_000;
const ZONE = "Europe/Berlin";

export const isPayName = (name: string): boolean => TPA_NAME.test(name);

/** Local wall clock of the zone, expressed as if it were UTC. */
export function wallClock(at: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) + at % 1000;
}

/** The next 00:00 German time strictly after `now` (summer time included). */
export function nextMidnight(now: number): number {
  const midnight = (Math.floor(wallClock(now) / DAY_MS) + 1) * DAY_MS;
  const guess = midnight - (wallClock(now) - now);
  return midnight - (wallClock(guess) - guess);
}

/** Reads the answer to "/bal": the whole amount as plain digits (cents are
 * dropped, never rounded up), "unreadable" for an unknown number format, or
 * null when the line is something else. */
export function parseBalance(line: string): string | "unreadable" | null {
  const match = /^[^\p{L}\p{N}]*(?:HugoSMP)?[^\p{L}\p{N}]*Dein Kontostand:\s*(.*)$/iu.exec(line.trim());
  if (!match) return null;
  const amount = /^\$?\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s*\$?$/.exec(match[1].trim());
  return amount ? amount[1].replace(/\./g, "").replace(/^0+(?=\d)/, "") : "unreadable";
}

/** Calls `run` shortly before every midnight with the remaining milliseconds. */
export class AutoPayScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private midnight = 0;

  constructor(private readonly run: (delayMs: number) => void, private readonly clock: () => number = Date.now) {}

  start(): void {
    if (this.timer) return;
    this.midnight = nextMidnight(this.clock() + AUTO_PAY_LEAD_MS);
    this.sleep();
  }

  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  /** Short sleeps, so that a corrected system clock never shifts the time. */
  private sleep(): void {
    const wait = this.midnight - AUTO_PAY_LEAD_MS - this.clock();
    this.timer = setTimeout(() => this.wake(), Math.min(MAX_SLEEP_MS, Math.max(0, wait)));
    this.timer.unref();
  }

  private wake(): void {
    const now = this.clock();
    if (now >= this.midnight - AUTO_PAY_LEAD_MS) {
      if (now - this.midnight <= MAX_LATE_MS) this.run(Math.max(0, this.midnight - now));
      this.midnight = nextMidnight(now + AUTO_PAY_LEAD_MS);
    } else this.midnight = nextMidnight(now + AUTO_PAY_LEAD_MS); // The clock may have been set back.
    this.sleep();
  }
}
