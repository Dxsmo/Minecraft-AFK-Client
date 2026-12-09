/**
 * Mirrors the vanilla server's chat spam counter: every chat message or slash
 * command adds 20, the counter drops by 1 per tick (50 ms), and a player is
 * kicked with "disconnect.spam" above 200. Automatic commands (/sell) only go
 * out while the counter stays well below that, so a short AutoSell interval
 * can never get the bot kicked; manual commands keep a larger headroom.
 */
export const AUTOMATIC_CHAT_LIMIT = 100;
export const MANUAL_CHAT_LIMIT = 180;
const PER_MESSAGE = 20;
const TICK_MS = 50;

export class ChatBudget {
  private level = 0;
  private at = 0;

  constructor(private clock: () => number = Date.now) {}

  private current(): number {
    const now = this.clock();
    if (this.at) this.level = Math.max(0, this.level - (now - this.at) / TICK_MS);
    this.at = now;
    return this.level;
  }

  /** True when one more message keeps the counter at or below `limit`. */
  allows(limit = AUTOMATIC_CHAT_LIMIT): boolean { return this.current() + PER_MESSAGE <= limit; }

  /** Milliseconds until one more message fits under `limit`. */
  waitMs(limit = AUTOMATIC_CHAT_LIMIT): number { return Math.max(0, Math.ceil((this.current() + PER_MESSAGE - limit) * TICK_MS)); }

  /** Count a message that was sent to the server. */
  record(): void { this.level = this.current() + PER_MESSAGE; }
}
