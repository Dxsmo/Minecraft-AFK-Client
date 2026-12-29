/**
 * Collects the answer to "/homes" from the server's chat lines:
 *
 *   [HugoSMP] Deine Homes:
 *   – s
 *   – melon
 *
 * Other server lines (a sale, an announcement) can arrive in between and are
 * ignored; the list ends when no further item arrives within `idleMs`. Only
 * server lines (no player sender) count.
 */
export const MAX_HOMES = 64;
const HEADER = /^(?:\[[^\]]{1,32}\]\s*)?(?:deine homes|your homes|homes)\b[^:]{0,24}:\s*(.*)$/i;
const EMPTY = /^(?:\[[^\]]{1,32}\]\s*)?(?:du hast (?:noch )?keine homes|you (?:do not|don't) have any homes|no homes)/i;
const ITEM = /^\s*[-–—•·*>»]\s*(\S.*?)\s*$/u;
const HOME_NAME = /^[^\s\p{Cc}]{1,64}$/u;

export function isHomeName(name: string): boolean { return HOME_NAME.test(name); }

export class HomesCollector {
  private items: string[] | null = null;
  private lastAt = 0;
  private expectUntil = 0;

  constructor(private readonly onHomes: (homes: string[]) => void, private readonly idleMs = 1500, private readonly clock = Date.now) {}

  /** Feed one formatting-free server line. */
  line(text: string): void {
    const now = this.clock();
    this.flushIfIdle(now);
    const clean = text.trim();
    if (EMPTY.test(clean)) { this.items = null; this.onHomes([]); return; }
    const header = clean.match(HEADER);
    if (header) {
      this.finish();
      // Some servers put the list on the header line: "Homes: a, b, c".
      const inline = header[1].split(/[,\s]+/).map(part => part.trim()).filter(isHomeName);
      this.items = inline.slice(0, MAX_HOMES);
      this.lastAt = now;
      return;
    }
    if (!this.items) return;
    const item = clean.match(ITEM)?.[1];
    if (!item || !isHomeName(item)) return;
    if (this.items.length < MAX_HOMES && !this.items.includes(item)) this.items.push(item);
    this.lastAt = now;
  }

  /** Call periodically; ends a list after `idleMs` without a new item. */
  flushIfIdle(now = this.clock()): void {
    if (this.items && now - this.lastAt >= this.idleMs) this.finish();
  }

  get collecting(): boolean { return this.items !== null; }

  /** We asked for "/homes" ourselves: an answer without items means "no homes". */
  expect(ms: number): void { this.expectUntil = this.clock() + ms; }

  private finish(): void {
    const items = this.items;
    this.items = null;
    // A header without any item is ambiguous (e.g. a help line) unless we
    // just asked for the list ourselves.
    if (items && (items.length || this.clock() < this.expectUntil)) this.onHomes(items);
  }
}
