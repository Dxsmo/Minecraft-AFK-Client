import { TPA_NAME } from "./quickActions.js";

/** The bots prepare (finish a sale, close menus) this long before the payment time. */
export const AUTO_PAY_LEAD_MS = 3000;
/** A busy host may wake up late; only after this long (asleep, clock corrected) the time is skipped. */
const MAX_LATE_MS = 50_000;
const MINUTE_MS = 60_000, HOUR_MS = 3_600_000;
const ZONE = "Europe/Berlin";

export const isPayName = (name: string): boolean => TPA_NAME.test(name);

/** One receiver and its share of the balance, in whole percent. */
export type PayShare = { name: string; percent: number };
export const MAX_PAY_SHARES = 8;

/** Complete and payable: valid, different names whose shares are 100 % together. */
export function arePayShares(shares: PayShare[]): boolean {
  return shares.length > 0 && shares.length <= MAX_PAY_SHARES
    && shares.every(({ name, percent }) => isPayName(name) && Number.isInteger(percent) && percent >= 1 && percent <= 100)
    && new Set(shares.map(({ name }) => name.toLowerCase())).size === shares.length
    && shares.reduce((sum, { percent }) => sum + percent, 0) === 100;
}

/** The stored receivers of an account; anything incomplete counts as "none", so nobody gets a wrong share. */
export function parsePayShares(raw: string): PayShare[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const shares = value.map(entry => ({ name: String(entry?.name ?? ""), percent: Number(entry?.percent) }));
    return arePayShares(shares) ? shares : [];
  } catch {
    return [];
  }
}

/** Splits whole dollars by percent. The last receiver also gets what rounding leaves. */
export function splitAmount(total: bigint, shares: PayShare[]): bigint[] {
  const amounts = shares.map(({ percent }) => total * BigInt(percent) / 100n);
  amounts[amounts.length - 1] += total - amounts.reduce((sum, amount) => sum + amount, 0n);
  return amounts;
}

export const MAX_PAY_TIMES = 12;
export const DEFAULT_PAY_TIME = "00:00";
/** A wall clock time of the day, "HH:MM". */
export const PAY_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** The stored, comma-separated times of an account. */
export const parsePayTimes = (raw: string): string[] => raw.split(",").filter(time => PAY_TIME.test(time));

/** Local wall clock of the zone, expressed as if it were UTC. */
export function wallClock(at: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) + at % 1000;
}

/** German "HH:MM" of a full minute. The hour that comes twice when summer time ends counts only once. */
export function payTimeAt(minute: number): string | null {
  const local = wallClock(minute);
  return wallClock(minute - HOUR_MS) === local ? null : new Date(local).toISOString().slice(11, 16);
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

/** Calls `run` shortly before every full minute with its German time and the remaining milliseconds. */
export class AutoPayScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private minute = 0;

  constructor(private readonly run: (time: string, delayMs: number) => void, private readonly clock: () => number = Date.now) {}

  start(): void { if (!this.timer) this.sleep(); }

  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  /** Never longer than a minute, so that a corrected system clock never shifts the time. */
  private sleep(): void {
    const now = this.clock();
    this.minute = (Math.floor((now + AUTO_PAY_LEAD_MS) / MINUTE_MS) + 1) * MINUTE_MS;
    this.timer = setTimeout(() => this.wake(), this.minute - AUTO_PAY_LEAD_MS - now);
    this.timer.unref();
  }

  private wake(): void {
    const early = this.minute - this.clock();
    // Outside this window the clock was changed or the host slept.
    if (early <= AUTO_PAY_LEAD_MS && early >= -MAX_LATE_MS) {
      const time = payTimeAt(this.minute);
      if (time) this.run(time, Math.max(0, early));
    }
    this.sleep();
  }
}
