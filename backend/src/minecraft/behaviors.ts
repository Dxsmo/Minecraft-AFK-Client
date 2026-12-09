import { isBlockedAfkCommand, AFK_BLOCK_MESSAGE } from "../minecraft/slashCommands.js";
import { matchText, readMultiplier, tooltipText } from "../minecraft/sellMultipliers.js";
import { parseSellEarning } from "../minecraft/sellEarnings.js";
import { getSpawnerType, SPAWNER_INTERVAL_MAX_MINUTES, SPAWNER_TYPES } from "../minecraft/spawners.js";
import { ChatBudget } from "../minecraft/chatBudget.js";

export type BehaviorConfig = { crouch_enabled?: boolean; auto_button?: "off" | "left" | "right"; autosell_enabled?: boolean;
  autosell_interval_seconds?: number; autosell_command?: string;
  /** "new": the /sell menu stays open; items are shifted in continuously and its sell button is clicked every interval. */
  autosell_mode?: "old" | "new"; spawner_type?: string; spawner_drop_items?: string[]; spawner_sell_items?: string[];
  /** Master switch of the spawner emptier: nothing spawner-related runs while false. */
  spawner_enabled?: boolean;
  /** "manual": only the Clean-Spawner button; "interval": also one complete emptying every spawner_interval_minutes. */
  spawner_mode?: "manual" | "interval"; spawner_interval_minutes?: number };
export type GameSlot = { slot: number; itemId: string; count: number; displayName: string; tooltipLines: string[] };
export type GameInventory = { menuId: string; title: string; containerSlots: number[]; playerSlots: number[]; slots: GameSlot[] };
export interface GameGateway {
  nativeAutosell?: boolean;
  suspendSell?(durationMs: number, command?: string): Promise<void>;
  held(config: BehaviorConfig): Promise<void>;
  sneak(): Promise<void>;
  chat(text: string): Promise<void>;
  inventory(): Promise<GameInventory>;
  click(menu: string, slot: number, action: "transfer" | "drop" | "left"): Promise<void>;
  transferAll?(menu: string): Promise<void>;
  close(menu: string): Promise<void>;
  /** Right-click the nearest reachable spawner that is not in `skip` (or
   * `prefer` when it is reachable) and return its position key "x,y,z", or
   * null when none was clicked. `releaseSneak` briefly lifts held sneak for
   * this one click (only used when a sneaking click did not open it). */
  openSpawner(releaseSneak: boolean, skip?: ReadonlySet<string>, prefer?: string): Promise<string | null>;
}
export type BotOutput = (event: Record<string, unknown>) => void;
type Sell = { requested: number; opened: number | null; menu: string | null; targets: number[] | null; pending: { slot: GameSlot; batch?: GameSlot[]; at: number; confirmed: boolean } | null };
type Foreground = { kind: "multipliers"; deadline: number; opened: number | null; menu: string | null; previousMenu: string; next: number };
type SpawnerJob = { manual: boolean; position: string; deadline: number; requested: number; releaseTried: boolean; opened: number | null; menu: string | null;
  previousMenu: string; next: number; pending: { fingerprint: string; at: number } | null; misses: number; lastSell: number; actions: number };
type SpawnerAction = { kind: "drop_player" | "take" | "drop_page" | "sell"; slot: number } | { kind: "idle"; reason?: string };
/** Stacks of sell-configured items on the first page that trigger "Alles verkaufen". */
export const SPAWNER_SELL_STACKS = 30;
const SPAWNER_STEP_MS = 250;
const SPAWNER_CONFIRM_MS = 3000;
const SPAWNER_ONCE_LIMIT_MS = 120_000;
/** A spawner of another type is skipped this long (or until the type setting changes). */
const SPAWNER_WRONG_TYPE_MS = 24 * 3_600_000;
/** New AutoSell mode: the sell button of the /sell menu (row 4, slot 9). */
export const KEEP_SELL_BUTTON_SLOT = 35;
/** Reopen delay after the kept /sell menu was closed (teleport, server, spawner). */
const KEEP_REOPEN_MS = 1500;
/** A shift click is judged after the server had time to correct a prediction. */
const KEEP_CHECK_MS = 400;
const KEEP_RECORD_MS = 2000;
/** An item that comes back this often is not accepted by the sell menu. */
const KEEP_BOUNCES = 3;
const KEEP_REJECT_MS = 10 * 60_000;
/** A full menu is sold right away, but never faster than this. */
const KEEP_FULL_CLICK_MS = 250;
type KeepShift = { itemId: string; count: number; at: number };
type Keep = { requested: number; menu: string | null; opened: number; layout: Set<number> | null; button: string | null;
  nextClick: number; lastClick: number; shifts: Map<number, KeepShift> };
const plain = (text: string) => tooltipText(text).trim();
const sellTitle = (text: string) => /^(items verkaufen|sell)$/i.test(plain(text));
const teleportSuccess = (text: string) => /^(?:<(?:HugoSMP)>|\[HugoSMP\])?\s*(?:Du wurdest zu deinem Home .+ teleportiert!|[^:]+ hat deine Teleportations-Anfrage angenommen!|Du hast die Teleportations-Anfrage von .+ angenommen!)$/i.test(plain(text));

/** One serialized scheduler for both editions. Deadlines are finite and
 * independent of inventory traffic; transitions always clear stale ownership. */
export class AutomationBehaviors {
  private cfg: BehaviorConfig;
  private online = false;
  private readyAt = 0;
  private nextSell = 0;
  /** Keeps automatic /sell under the server's chat spam kick ("disconnect.spam"). */
  private readonly chatBudget: ChatBudget;
  private pauseStart = 0;
  private pauseEnd = 0;
  private manualUntil = 0;
  private nextSneak = 0;
  private sneakChecks: number[] = [];
  private commands: Array<{ type: string; text?: string }> = [];
  /** Informational commands (e.g. "/homes") that never close menus or pause work. */
  private quietCommands: string[] = [];
  private sell: Sell | null = null;
  private foreground: Foreground | null = null;
  private commandCredits = 3;
  private creditAt = 0;
  private lastFailure = -Infinity;
  private generation = 0;
  private inventoryBlockedUntil = 0;
  private lastQueueWarning = -Infinity;
  private spawner: SpawnerJob | null = null;
  /** Next automatic emptying in interval mode. */
  private nextIntervalAt = 0;
  private spawnerWarnings = new Map<string, number>();
  /** Spawners in reach that turned out to be another type: position → skip until. */
  private wrongSpawners = new Map<string, number>();
  /** New AutoSell mode: the /sell menu kept open (null while closed). */
  private keep: Keep | null = null;
  private nextKeepOpen = 0;
  private keepAnnounced = false;
  /** Item ids the sell menu sent back: bounce count, and skip-until once rejected. */
  private keepBounces = new Map<string, number>();
  private keepRejected = new Map<string, number>();
  private keepLogs = new Map<string, number>();
  /** False when the gateway records chat into a budget it shares with us. */
  private readonly ownBudget: boolean;

  constructor(config: BehaviorConfig, private game: GameGateway, private emit: BotOutput, private clock = Date.now, budget?: ChatBudget) {
    this.cfg = { ...config };
    this.chatBudget = budget ?? new ChatBudget(clock);
    this.ownBudget = !budget;
  }

  async configure(config: BehaviorConfig): Promise<void> {
    const modeChanged = (config.autosell_mode ?? "old") !== (this.cfg.autosell_mode ?? "old");
    const changed = config.autosell_enabled !== this.cfg.autosell_enabled || config.autosell_interval_seconds !== this.cfg.autosell_interval_seconds || config.autosell_command !== this.cfg.autosell_command || modeChanged;
    const wasInterval = this.spawnerInterval, previousMinutes = this.cfg.spawner_interval_minutes;
    if (config.spawner_type !== this.cfg.spawner_type) this.wrongSpawners.clear();
    this.cfg = { ...config };
    await this.game.held(this.cfg);
    if (!config.autosell_enabled || modeChanged) await this.cancelSell();
    if (!this.keepMode) await this.cancelKeep();
    if (modeChanged) { this.keepAnnounced = false; this.keepBounces.clear(); this.keepRejected.clear(); }
    if (changed) {
      this.nextSell = this.nextKeepOpen = this.clock();
      if (this.keep) this.keep.nextClick = Math.min(this.keep.nextClick, this.clock() + this.keepIntervalMs);
    }
    // Switching the interval on (or changing it) empties right away, then every interval.
    if (this.spawnerInterval && (!wasInterval || previousMinutes !== config.spawner_interval_minutes)) this.nextIntervalAt = this.clock();
    if (this.spawner && !this.spawnerActive) await this.stopSpawner("Spawner-Entleerer deaktiviert; Menü geschlossen");
  }

  /** New AutoSell mode: /sell stays open and its sell button is clicked every interval. */
  get keepMode(): boolean { return !!this.cfg.autosell_enabled && this.cfg.autosell_mode === "new" && !this.game.nativeAutosell; }
  /** Menu id of the kept /sell menu while it is open (auto button may keep working there). */
  get keptMenu(): string | null { return this.keep?.menu ?? null; }
  private get keepIntervalMs(): number { return Math.max(250, (this.cfg.autosell_interval_seconds ?? 60) * 1000); }

  /** The spawner emptier is switched on and has a spawner type. */
  get spawnerActive(): boolean { return !!this.cfg.spawner_enabled && !!this.cfg.spawner_type; }
  get spawnerInterval(): boolean { return this.spawnerActive && this.cfg.spawner_mode === "interval"; }
  private get spawnerIntervalMs(): number {
    return Math.min(SPAWNER_INTERVAL_MAX_MINUTES, Math.max(1, Math.round(this.cfg.spawner_interval_minutes ?? 15))) * 60_000;
  }
  /** True when an interval emptying is due. */
  get wantsSpawner(): boolean { return this.online && this.spawnerInterval && !this.spawner && this.clock() >= this.nextIntervalAt && this.clock() >= this.readyAt; }

  async spawned(): Promise<void> {
    this.online = true;
    this.transition();
    await this.game.held(this.cfg);
  }

  joining(): void { this.online = false; this.resetTasks(); }

  transition(): void {
    this.resetTasks();
    this.readyAt = this.clock() + 2000;
    this.nextSell = this.nextKeepOpen = this.readyAt;
    this.nextSneak = 0;
    this.nextIntervalAt = this.readyAt + 3000;
    this.scheduleSneak();
  }

  pause(afterMs: number, resumeMs: number): void {
    const now = this.clock(); this.pauseStart = now + afterMs; this.pauseEnd = now + resumeMs;
    if (resumeMs === 0) this.pauseStart = this.pauseEnd = 0;
  }

  enqueue(type: string, text?: string): void {
    const now = this.clock();
    if (type !== "chat" && this.commands.some(command => command.type === type && command.text === text)) return;
    if (this.commands.length >= 32) {
      if (now - this.lastQueueWarning >= 30_000) {
        this.lastQueueWarning = now;
        this.emit({ type: "warning", message: "Befehlswarteschlange voll; weitere Befehle vorerst verworfen" });
      }
      return;
    }
    this.commands.push({ type, text });
  }

  enqueueQuiet(text: string): void {
    if (!this.quietCommands.includes(text) && this.quietCommands.length < 8) this.quietCommands.push(text);
  }

  checkSneak(): void { if (this.cfg.crouch_enabled) this.nextSneak = 0; }

  onChat(sender: string | null, message: string): void {
    if (sender && sender.toLowerCase() !== "hugosmp") return;
    if (teleportSuccess(message)) { this.scheduleSneak(); this.nextSneak = 0; }
    // A hopper can refill the same slot before the next snapshot. A genuine
    // server payout still confirms that pending transfer; unchanged counts
    // alone must not turn a successful sale into a timeout.
    if (/^(?:\[HugoSMP\]|<HugoSMP>)?\s*\+\$/i.test(plain(message)) && parseSellEarning(message) !== null) {
      if (this.sell?.pending) this.sell.pending.confirmed = true;
    }
    if (/^(?:\[HugoSMP\]\s*)?Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird[.!]?$/i.test(plain(message))) {
      this.resetTasks(); this.inventoryBlockedUntil = this.clock() + 2000;
      this.readyAt = this.inventoryBlockedUntil; this.nextSell = this.nextKeepOpen = this.readyAt;
    }
  }

  private scheduleSneak(): void {
    const due = this.clock() + 3000;
    if (due - (this.sneakChecks.at(-1) ?? -Infinity) >= 50) this.sneakChecks.push(due);
    if (this.sneakChecks.length > 64) this.sneakChecks.shift();
  }

  private resetTasks(): void { this.generation++; this.sell = null; this.foreground = null; this.spawner = null; this.keep = null; }

  /** Native AutoSell has its own game-thread timer. Idle maintenance must not
   * repeatedly run the backend sale loop for every incoming world snapshot. */
  needsTick(): boolean {
    if (!this.online) return false;
    const now = this.clock();
    return !!this.commands.length || !!this.quietCommands.length || !!this.foreground || !!this.sell || !!this.spawner || this.spawnerInterval
      || (!!this.cfg.crouch_enabled && (now >= this.nextSneak || (this.sneakChecks[0] ?? Infinity) <= now))
      || (!this.game.nativeAutosell && !!this.cfg.autosell_enabled);
  }

  get hasForegroundWork(): boolean { return this.commands.length > 0 || this.foreground !== null || this.spawner !== null; }
  get ownsInteraction(): boolean { return this.hasForegroundWork || this.sell !== null || this.clock() < this.manualUntil; }
  /** A manual command/menu takes over; a running spawner run is dropped. */
  cancelForeground(): void { this.commands.length = 0; this.resetTasks(); }

  dispose(): void {
    this.online = false; this.resetTasks(); this.commands.length = 0; this.quietCommands.length = 0; this.sneakChecks.length = 0;
  }

  async tick(): Promise<void> {
    const now = this.clock();
    if (!this.online) return;
    // Native selling already handles this rejection on the game thread.
    // Do not turn a server loading lock into a user-command pause: a late
    // native menu would then be protected as "manual" and remain open forever.
    while (this.sneakChecks.length && this.sneakChecks[0] <= now) { this.sneakChecks.shift(); this.checkSneak(); }
    if (this.cfg.crouch_enabled && now >= this.nextSneak) {
      try { await this.game.sneak(); this.nextSneak = now + 30 * 60_000; }
      catch { this.nextSneak = now + 1000; } // Checks are intentionally silent.

    }
    if (this.quietCommands.length && now >= this.readyAt && this.creditReady(now)) {
      // Sent alongside whatever runs (an open spawner menu stays open).
      const text = this.quietCommands.shift()!;
      try { await this.dispatch(text); this.emit({ type: "behavior_log", message: `Command dispatched: ${text}` }); }
      catch (error) { this.emit({ type: "warning", message: `Befehl ${text} fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}` }); }
    }
    if (this.commands.length) {
      const command = this.commands[0];
      if (!this.creditReady(now)) return;
      this.commands.shift();
      try { await this.runCommand(command); }
      catch (error) {
        this.emit({ type: "warning", message: `Befehl ${command.text ?? command.type} fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}. Bei einem Timeout vor erneutem Senden die Serverantwort prüfen.` });
      }
      return;
    }
    if (now < this.inventoryBlockedUntil) return;
    const paused = now >= this.pauseStart && now < this.pauseEnd;
    if (paused) { await this.cancelSell(); await this.cancelKeep(); return; }
    if (now < this.readyAt) return;
    if (this.foreground) { await this.tickForeground(now); return; }
    if (this.spawner) { await this.tickSpawner(now); return; }
    if (this.spawnerInterval && now >= this.nextIntervalAt && now >= this.manualUntil && !this.sell) {
      // One complete emptying per interval; /sell waits only while it runs.
      this.nextIntervalAt = now + this.spawnerIntervalMs;
      await this.startSpawner(false);
      return;
    }
    if (!this.cfg.autosell_enabled || now < this.manualUntil) return;
    if (this.keepMode) await this.tickKeep(now);
    else if (!this.game.nativeAutosell) await this.tickSell(now);
  }

  private creditReady(now: number): boolean {
    if (!this.creditAt) this.creditAt = now;
    const credits = Math.floor((now - this.creditAt) / 1500);
    if (credits > 0) { this.commandCredits = Math.min(3, this.commandCredits + credits); this.creditAt += credits * 1500; }
    return this.commandCredits >= 1;
  }

  private async dispatch(text: string, automatic = false): Promise<void> {
    if (automatic && text !== "/sell") throw new Error("Automatic commands are limited to /sell");
    if (isBlockedAfkCommand(text)) { this.emit({ type: "warning", message: AFK_BLOCK_MESSAGE }); throw new Error("/afk ist gesperrt"); }
    await this.game.chat(text);
    if (this.ownBudget) this.chatBudget.record();
    if (!automatic) this.commandCredits--;
  }

  private async runCommand(command: { type: string; text?: string }): Promise<void> {
    if (this.game.nativeAutosell && command.type === "chat" && command.text) {
      // The native SendChat action atomically pauses selling and closes its
      // actual current menu. Inventory telemetry/settings writes must not hold
      // or discard a typed command, including during server loading locks.
      this.sell = null; this.foreground = null; this.spawner = null; this.keep = null;
      await this.dispatch(command.text);
      this.manualUntil = this.clock() + 5000;
      if (/^\/(?:tpaccept|tpyes)(?:\s|$)/i.test(command.text)) this.scheduleSneak();
      this.emit({ type: "behavior_log", message: `Command dispatched: ${command.text}` });
      return;
    }
    await this.game.suspendSell?.(5000, command.type === "chat" ? command.text : undefined);
    const generation = this.generation;
    this.sell = null;
    this.foreground = null;
    this.spawner = null;
    this.keep = null;
    const inventory = await this.game.inventory().catch(error => {
      // Typed commands need no inventory snapshot. Keep menu-dependent tasks
      // strict, but don't discard /home etc. during a telemetry resync.
      if (this.game.nativeAutosell && command.type === "chat") return { menuId: "", containerSlots: [] };
      throw error;
    });
    if (inventory.containerSlots.length) await this.game.close(inventory.menuId);
    this.manualUntil = this.clock() + 5000;
    if (command.type === "read_sell_multipliers") {
      await this.dispatch("/sellmulti");
      if (generation !== this.generation) return;
      const now = this.clock();
      this.foreground = { kind: "multipliers", deadline: now + 10_000, opened: null, menu: null, previousMenu: inventory.menuId, next: now };
    } else if (command.type === "clean_spawner") {
      await this.startSpawner(true, inventory.menuId);
    } else if (command.text) {
      await this.dispatch(command.text);
      this.manualUntil = this.clock() + 5000;
      if (/^\/(?:tpaccept|tpyes)(?:\s|$)/i.test(command.text)) this.scheduleSneak();
      this.emit({ type: "behavior_log", message: `Command dispatched: ${command.text}` });
    }
  }

  private async tickSell(now: number): Promise<void> {
    if (!this.sell && now < this.nextSell) return;
    // Fetch current menu identity and slots, never a snapshot from before TP.
    const generation = this.generation;
    const inventory = await this.game.inventory();
    if (generation !== this.generation) return;
    now = this.clock();
    if (!this.sell && inventory.containerSlots.length) {
      // Only a known late sale GUI may be recovered. Manual/foreign menus stay open.
      if (sellTitle(inventory.title)) { await this.game.close(inventory.menuId); this.nextSell = now + 500; }
      return;
    }
    if (!this.sell) {
      if (now < this.nextSell) return;
      // A short interval never outruns the server's chat spam limit.
      if (!this.chatBudget.allows()) { this.nextSell = now + this.chatBudget.waitMs(); return; }
      const sale: Sell = { requested: now, opened: null, menu: null, targets: null, pending: null };
      this.sell = sale;
      try { await this.dispatch("/sell", true); }
      catch (error) { if (this.sell === sale) { this.sell = null; this.nextSell = this.clock() + 5000; } throw error; }
      if (this.sell !== sale || generation !== this.generation) return;
      sale.requested = this.clock();
      this.nextSell = now + Math.max(250, (this.cfg.autosell_interval_seconds ?? 60) * 1000);
      return;
    }
    const sale = this.sell;
    if (sale.opened === null && now - sale.requested >= 10_000) { await this.failSell("Verkaufsmenü hat nicht rechtzeitig geantwortet"); return; }
    if (sale.opened !== null && now - sale.opened >= 120_000) { await this.failSell("Zeitlimit für diesen Verkauf erreicht"); return; }
    if (!inventory.containerSlots.length) {
      if (sale.menu) { this.sell = null; this.nextSell = Math.max(this.nextSell, now); }
      return;
    }
    if (!sellTitle(inventory.title)) { this.sell = null; return; }
    if (sale.menu && sale.menu !== inventory.menuId) { this.sell = null; return; }
    if (!sale.menu) { sale.menu = inventory.menuId; sale.opened = now; }
    const populated = inventory.slots.filter(slot => inventory.playerSlots.includes(slot.slot) && slot.count > 0).map(slot => slot.slot);
    // A newly opened menu can arrive before its content packet. A genuinely
    // empty inventory receives the same bounded loading window.
    if (!sale.targets && !populated.length && now - sale.opened! < 500) return;
    sale.targets ??= populated;
    if (sale.pending) {
      const before = sale.pending.batch ?? [sale.pending.slot];
      const unchanged = before.every(previous => {
        const current = inventory.slots.find(slot => slot.slot === previous.slot);
        return current && current.itemId === previous.itemId && current.count >= previous.count;
      });
      if (!sale.pending.confirmed && unchanged) {
        // A batch has already attempted every target. Virtual sell menus can
        // keep/refill the same counts, and some only pay out when closed.
        // Finish that pass at the next scheduled sale instead of imposing a
        // five-second confirmation wait on every short interval. This does
        // not count as a confirmed payout; earnings still come from chat.
        if (sale.pending.batch && now >= this.nextSell) {
          await this.cancelSell();
          await this.tick();
          return;
        }
        if (now - sale.pending.at >= 5000) await this.failSell("Item-Transfer wurde nicht bestätigt");
        return;
      }
      sale.pending = null;
    }
    if (this.game.transferAll && sale.targets.length) {
      const items = inventory.slots.filter(slot => sale.targets!.includes(slot.slot) && slot.count > 0);
      sale.targets = [];
      if (!items.length) { await this.cancelSell(); return; }
      const pending = { slot: { ...items[0] }, batch: items.map(item => ({ ...item })), at: now, confirmed: false };
      sale.pending = pending;
      try {
        // One game-thread action sends all ordinary shift-clicks. The server
        // still owns acceptance/payouts; the next pass retries remaining stock.
        await this.game.transferAll(inventory.menuId);
        if (this.sell === sale && sale.pending === pending) pending.at = this.clock();
      } catch { if (this.sell === sale && !pending.confirmed) await this.failSell("Item-Transfer wurde abgelehnt"); }
      return;
    }
    const slotIndex = sale.targets.shift();
    if (slotIndex === undefined) { await this.cancelSell(); return; }
    const item = inventory.slots.find(slot => slot.slot === slotIndex && slot.count > 0);
    if (!item) return;
    const pending = { slot: { ...item }, at: now, confirmed: false };
    sale.pending = pending;
    try {
      await this.game.click(inventory.menuId, item.slot, "transfer");
      if (this.sell === sale && sale.pending === pending) pending.at = this.clock();
    } catch { if (this.sell === sale && !pending.confirmed) await this.failSell("Item-Transfer wurde abgelehnt"); }
  }

  private async tickForeground(now: number): Promise<void> {
    const task = this.foreground!;
    if (now < task.next) return;
    const inventory = await this.game.inventory();
    if (this.foreground !== task) return;
    now = this.clock();
    if (now >= task.deadline) {
      if (task.menu) await this.closeOwned(task.menu);
      this.foreground = null;
      this.emit({ type: "warning", message: `Desmo: SELL MULTI nicht vollständig lesbar (10s Timeout); ${this.describeMultiplierMenu(inventory, task)}; keine unvollständigen Ergebnisse ausgegeben` });
      return;
    }
    if (!inventory.containerSlots.length) { if (task.menu) this.foreground = null; return; }
    if (inventory.menuId === task.previousMenu) return;
    if (task.menu && task.menu !== inventory.menuId) { this.foreground = null; return; }
    if (!task.menu) { task.menu = inventory.menuId; task.opened = now; }
    // The title may be drawn with resource-pack glyphs or small caps
    // ("SELLMULTI"). Only the menu opened after our own /sellmulti plus nine
    // valid tooltips identifies it, so the title is not required to match.
    const entries = this.multiplierEntries(inventory);
    if (entries.length === 9 && entries.every(Boolean)) {
      await this.game.close(inventory.menuId); this.foreground = null;
      this.emit({ type: "sell_multipliers", entries });
    }
  }

  private multiplierEntries(inventory: GameInventory) {
    return inventory.containerSlots.slice(0, 9).map(index => {
      const slot = inventory.slots.find(item => item.slot === index);
      return slot ? readMultiplier(slot.displayName, slot.tooltipLines) : null;
    });
  }

  private describeMultiplierMenu(inventory: GameInventory, task: Foreground): string {
    if (!inventory.containerSlots.length || inventory.menuId === task.previousMenu) return "kein Menü geöffnet";
    const entries = this.multiplierEntries(inventory);
    const bounded = (text: string) => Array.from(plain(text).replace(/[\r\n]/g, " ")).slice(0, 160).join("");
    let detail = `Titel ${JSON.stringify(bounded(inventory.title))}; ${inventory.containerSlots.length} GUI-Slots; Tooltips vollständig ${entries.filter(Boolean).length}/9`;
    const first = entries.findIndex(entry => !entry);
    const slot = first >= 0 ? inventory.slots.find(item => item.slot === inventory.containerSlots[first]) : undefined;
    if (first >= 0) detail += slot ? `; Slot ${first + 1}: Name ${JSON.stringify(bounded(slot.displayName))}, Lore ${JSON.stringify(slot.tooltipLines.slice(0, 6).map(bounded))}` : `; Slot ${first + 1} leer`;
    return detail;
  }

  // --- Spawner -------------------------------------------------------------

  private spawnerWarning(message: string, everyMs = 60_000): void {
    const now = this.clock();
    if (now - (this.spawnerWarnings.get(message) ?? -Infinity) < everyMs) return;
    this.spawnerWarnings.set(message, now);
    this.emit({ type: "warning", message });
  }

  /** Opens the spawner within reach. A sneaking click is tried first so held
   * sneak is never released unless the server ignores that click. */
  private async startSpawner(manual: boolean, previousMenu?: string): Promise<void> {
    const generation = this.generation;
    if (!this.spawnerActive) {
      this.emit({ type: "warning", message: this.cfg.spawner_enabled ? "Spawner: kein Spawner-Typ in den Einstellungen gewählt"
        : "Spawner: Spawner-Entleerer ist in den Einstellungen deaktiviert" });
      return;
    }
    // A kept /sell menu is closed for the run and reopened afterwards.
    this.keep = null;
    if (previousMenu === undefined) {
      const inventory = await this.game.inventory();
      if (generation !== this.generation) return;
      if (inventory.containerSlots.length) await this.game.close(inventory.menuId);
      previousMenu = inventory.menuId;
    }
    const skip = this.skippedSpawners();
    const opened = await this.game.openSpawner(false, skip);
    if (generation !== this.generation) return;
    const now = this.clock();
    if (!opened) {
      const label = getSpawnerType(this.cfg.spawner_type ?? "")?.label ?? this.cfg.spawner_type;
      const reason = skip.size ? `kein ${label}-Spawner in Reichweite (${skip.size} andere${skip.size === 1 ? "r" : ""} Spawner geprüft)` : "kein erreichbarer Spawner gefunden";
      if (manual) this.emit({ type: "warning", message: `Spawner: ${reason}` });
      else this.spawnerWarning(`Spawner: ${reason}; nächster Versuch beim nächsten Intervall`);
      return;
    }
    this.spawner = { manual, position: opened, deadline: now + SPAWNER_ONCE_LIMIT_MS, requested: now, releaseTried: false,
      opened: null, menu: null, previousMenu, next: now + 150, pending: null, misses: 0, lastSell: -Infinity, actions: 0 };
  }

  private async stopSpawner(message?: string): Promise<void> {
    const job = this.spawner;
    this.spawner = null;
    if (job?.menu) await this.closeOwned(job.menu).catch(() => {});
    if (message) this.emit({ type: "behavior_log", message });
  }

  private spawnerEnded(): void { this.spawner = null; }

  private skippedSpawners(): Set<string> {
    const now = this.clock();
    for (const [position, until] of this.wrongSpawners) if (until <= now) this.wrongSpawners.delete(position);
    return new Set(this.wrongSpawners.keys());
  }

  /** Proof that this is another spawner type: an item on the page that only
   * another catalog type produces (raw beef → Cow while Skeleton is set).
   * Extra drops of the right mob (leather at a cow spawner, a rare bow) or
   * unknown items are never proof. Only judged when the button row was found,
   * so GUI decoration can never be mistaken for loot. */
  private foreignSpawnerItem(inventory: GameInventory): { item: string; type: string } | null {
    const type = getSpawnerType(this.cfg.spawner_type ?? "");
    if (!type) return null;
    const { storage, buttonsFound } = this.spawnerStorage(inventory);
    if (!buttonsFound) return null;
    const own = new Set(type.items.map(item => item.id));
    for (const slot of storage) {
      if (own.has(slot.itemId)) continue;
      const other = SPAWNER_TYPES.find(candidate => candidate.id !== type.id && candidate.items.some(item => item.id === slot.itemId));
      if (other) return { item: slot.itemId, type: other.label };
    }
    return null;
  }

  /** Loot slots of the spawner page: every row above its button row. */
  private spawnerStorage(inventory: GameInventory) {
    const drop = new Set(this.cfg.spawner_drop_items ?? []), sell = new Set(this.cfg.spawner_sell_items ?? []);
    const container = new Set(inventory.containerSlots);
    const top = inventory.slots.filter(slot => container.has(slot.slot) && slot.count > 0);
    const label = (slot: GameSlot) => matchText([slot.displayName, ...slot.tooltipLines].join(" "));
    const sellButton = top.find(slot => !drop.has(slot.itemId) && !sell.has(slot.itemId) && /alles verkaufen|sell all/.test(label(slot)));
    const pageButton = top.find(slot => !drop.has(slot.itemId) && !sell.has(slot.itemId) && /seite droppen|drop (?:the )?(?:whole |entire )?page/.test(label(slot)));
    const buttons = [sellButton, pageButton].filter((slot): slot is GameSlot => !!slot).map(slot => slot.slot);
    const firstIndex = inventory.containerSlots[0] ?? 0;
    const buttonRow = buttons.length ? firstIndex + Math.floor((Math.min(...buttons) - firstIndex) / 9) * 9 : Infinity;
    const storage = top.filter(slot => slot.slot < buttonRow && !buttons.includes(slot.slot));
    return { top, sellButton, pageButton, storage, buttonsFound: buttons.length > 0 };
  }

  /** Pure decision for one step on the spawner's first page. */
  private spawnerAction(inventory: GameInventory, job: SpawnerJob, now: number): SpawnerAction {
    const drop = new Set(this.cfg.spawner_drop_items ?? []), sell = new Set(this.cfg.spawner_sell_items ?? []);
    // Storage is every row above the button row (the bottom row of the GUI).
    const { sellButton, pageButton, storage } = this.spawnerStorage(inventory);
    const dropStacks = storage.filter(slot => drop.has(slot.itemId));
    const sellStacks = storage.filter(slot => sell.has(slot.itemId));
    const otherStacks = storage.filter(slot => !drop.has(slot.itemId) && !sell.has(slot.itemId));
    const player = new Set(inventory.playerSlots);
    const playerItems = inventory.slots.filter(slot => player.has(slot.slot) && slot.count > 0);
    // 1. Anything configured as "drop" that is already in the player inventory goes first.
    const carried = playerItems.find(slot => drop.has(slot.itemId));
    if (carried) return { kind: "drop_player", slot: carried.slot };
    // 2. A page full of sell items is cleared first, even while drops keep coming.
    if (sellButton && sellStacks.length >= SPAWNER_SELL_STACKS && now - job.lastSell >= 3000) return { kind: "sell", slot: sellButton.slot };
    if (dropStacks.length) {
      // 3. "Ganze Seite droppen" only when every stack on the page is a drop item.
      if (pageButton && !sellStacks.length && !otherStacks.length) return { kind: "drop_page", slot: pageButton.slot };
      // 4. Otherwise click one stack into the inventory; step 1 drops it next.
      if (playerItems.length < inventory.playerSlots.length) return { kind: "take", slot: dropStacks[0].slot };
      return { kind: "idle", reason: "Spawner: Inventar ist voll; kann keine Drop-Items aus dem Spawner nehmen" };
    }
    // 5. Only sell items left on the page: sell them.
    if (sellButton && sellStacks.length && !otherStacks.length && now - job.lastSell >= 3000) {
      return { kind: "sell", slot: sellButton.slot };
    }
    return { kind: "idle" };
  }

  private async tickSpawner(now: number): Promise<void> {
    const job = this.spawner!;
    if (now < job.next) return;
    const inventory = await this.game.inventory();
    if (this.spawner !== job) return;
    now = this.clock();
    if (!inventory.containerSlots.length || inventory.menuId === job.previousMenu) {
      if (job.menu) {
        // Closed by the server, a teleport or a player.
        this.spawnerEnded();
        this.emit({ type: "behavior_log", message: "Spawner-Menü wurde geschlossen; Durchlauf beendet" });
        return;
      }
      if (!job.releaseTried && this.cfg.crouch_enabled && now - job.requested >= 1500) {
        // The server ignored the sneaking click: lift sneak for this one click only.
        job.releaseTried = true; job.requested = now;
        const generation = this.generation;
        await this.game.openSpawner(true, undefined, job.position);
        if (this.spawner === job && generation === this.generation) job.next = this.clock() + 150;
        return;
      }
      if (now - job.requested >= 4000) {
        this.spawnerEnded();
        this.spawnerWarning("Spawner: Spawner-Menü hat sich nicht geöffnet", 0);
        return;
      }
      job.next = now + 100;
      return;
    }
    if (job.menu && job.menu !== inventory.menuId) { this.spawnerEnded(); return; }
    if (!job.menu) {
      job.menu = inventory.menuId; job.opened = now;
      this.emit({ type: "behavior_log", message: job.manual ? "Spawner geöffnet; Durchlauf gestartet" : "Spawner geöffnet; Intervall-Entleerung gestartet" });
    }
    if (now >= job.deadline) {
      await this.game.close(inventory.menuId); this.spawnerEnded();
      this.emit({ type: "behavior_log", message: "Spawner: Durchlauf nach 2 Minuten beendet (Spawner produziert schneller als geleert wird); Menü geschlossen" });
      return;
    }
    const fingerprint = inventory.slots.map(slot => `${slot.slot}:${slot.itemId}:${slot.count}`).join("|");
    if (job.pending) {
      if (fingerprint === job.pending.fingerprint) {
        if (now - job.pending.at < SPAWNER_CONFIRM_MS) { job.next = now + 100; return; }
        if (++job.misses >= 5) {
          await this.game.close(inventory.menuId);
          this.spawnerEnded();
          this.spawnerWarning("Spawner: Server reagiert nicht auf Klicks; Menü geschlossen", 0);
          return;
        }
      } else job.misses = 0;
      job.pending = null;
    }
    // A freshly opened menu can arrive before its content.
    if (!inventory.slots.some(slot => inventory.containerSlots.includes(slot.slot)) && now - job.opened! < 1000) { job.next = now + 100; return; }
    const foreign = this.foreignSpawnerItem(inventory);
    if (foreign) {
      // Another spawner type (e.g. raw beef in a skeleton setup): close it,
      // remember it and open the next spawner in reach instead.
      this.wrongSpawners.set(job.position, now + SPAWNER_WRONG_TYPE_MS);
      await this.game.close(inventory.menuId);
      this.spawner = null;
      const label = getSpawnerType(this.cfg.spawner_type ?? "")?.label ?? this.cfg.spawner_type;
      this.emit({ type: "behavior_log", message: `Spawner bei ${job.position} ist ein ${foreign.type}-Spawner, kein ${label}-Spawner (enthält ${foreign.item.replace(/^minecraft:/, "")}); suche einen anderen` });
      await this.startSpawner(job.manual);
      return;
    }
    const action = this.spawnerAction(inventory, job, now);
    if (action.kind === "idle") {
      if (action.reason) this.spawnerWarning(action.reason);
      await this.game.close(inventory.menuId); this.spawnerEnded();
      this.emit({ type: "behavior_log", message: job.actions ? "Spawner aufgeräumt; Menü geschlossen" : "Spawner: nichts zu tun; Menü geschlossen" });
      return;
    }
    if (action.kind === "sell") job.lastSell = now;
    job.pending = { fingerprint, at: now };
    job.actions++;
    await this.game.click(inventory.menuId, action.slot, action.kind === "drop_player" ? "drop" : "left");
    if (this.spawner !== job) return;
    job.pending.at = this.clock();
    job.next = this.clock() + SPAWNER_STEP_MS;
  }

  // --- AutoSell, new mode ----------------------------------------------------

  private keepLog(message: string, type: "warning" | "behavior_log" = "behavior_log", everyMs = 60_000): void {
    const now = this.clock();
    if (now - (this.keepLogs.get(message) ?? -Infinity) < everyMs) return;
    this.keepLogs.set(message, now);
    this.emit({ type, message });
  }

  private async cancelKeep(): Promise<void> {
    const keep = this.keep; this.keep = null;
    if (keep?.menu) await this.closeOwned(keep.menu).catch(() => {});
  }

  /** /sell once, keep its menu open, shift every item in as soon as it
   * arrives and click the sell button (row 4, slot 9) every interval, or right
   * away when the menu is full. A closed menu is reopened. Items the menu sends
   * back are skipped for a while instead of being clicked endlessly. */
  private async tickKeep(now: number): Promise<void> {
    const generation = this.generation;
    let inventory: GameInventory;
    try { inventory = await this.game.inventory(); } catch { return; } // Still synchronizing.
    if (generation !== this.generation || !this.keepMode) return;
    now = this.clock();
    let keep = this.keep;
    const open = inventory.containerSlots.length > 0;
    if (!open) {
      if (keep?.menu) {
        // Closed by a teleport, the server or a player: open it again shortly.
        this.keep = null; this.nextKeepOpen = Math.max(this.nextKeepOpen, now + KEEP_REOPEN_MS);
        return;
      }
      if (keep) {
        if (now - keep.requested < 10_000) return;
        this.keep = null; this.nextKeepOpen = now + 5000;
        this.keepLog("AutoSell (neu): Verkaufsmenü hat nicht rechtzeitig geantwortet; versuche es weiter", "warning", 30_000);
        return;
      }
      if (now < this.nextKeepOpen) return;
      // Reopening never outruns the server's chat spam limit.
      if (!this.chatBudget.allows()) { this.nextKeepOpen = now + this.chatBudget.waitMs(); return; }
      const request: Keep = { requested: now, menu: null, opened: 0, layout: null, button: null, nextClick: 0, lastClick: -Infinity, shifts: new Map() };
      this.keep = request;
      try { await this.dispatch("/sell", true); }
      catch (error) { if (this.keep === request) this.keep = null; this.nextKeepOpen = this.clock() + 5000; throw error; }
      if (this.keep === request) request.requested = this.clock();
      return;
    }
    if (keep?.menu !== inventory.menuId) {
      // Only the answer to our own /sell is kept: its layout (button, panes)
      // is read before anything is shifted in.
      const answered = !!keep && keep.menu === null && now - keep.requested < 10_000;
      if (!answered) {
        if (keep?.menu) this.keep = keep = null;
        if (sellTitle(inventory.title)) {
          // A sell menu left open from before a teleport/reset: open it fresh.
          this.keep = null;
          await this.game.close(inventory.menuId).catch(() => {});
          this.nextKeepOpen = Math.max(this.nextKeepOpen, this.clock() + 500);
          return;
        }
        // Someone else's menu stays untouched; a pending /sell times out.
        if (keep && now - keep.requested >= 10_000) {
          this.keep = null; this.nextKeepOpen = now + 5000;
          this.keepLog("AutoSell (neu): Verkaufsmenü hat nicht rechtzeitig geantwortet; versuche es weiter", "warning", 30_000);
        }
        return;
      }
      keep = this.keep = { requested: keep?.requested ?? now, menu: inventory.menuId, opened: now, layout: null, button: null,
        nextClick: now + this.keepIntervalMs, lastClick: -Infinity, shifts: new Map() };
      if (!this.keepAnnounced) {
        this.keepAnnounced = true;
        this.emit({ type: "behavior_log", message: `AutoSell (neu): Verkaufsmenü bleibt offen; Items werden laufend hineingeschoben, Verkaufen-Button alle ${this.keepIntervalMs / 1000}s` });
      }
    }
    const menu = inventory.menuId;
    const container = new Set(inventory.containerSlots);
    const player = new Set(inventory.playerSlots);
    const top = inventory.slots.filter(slot => container.has(slot.slot) && slot.count > 0);
    const buttonSlot = inventory.containerSlots[KEEP_SELL_BUTTON_SLOT];
    if (!keep.layout) {
      // The menu's own items (button, glass panes) arrive after the open packet.
      if (!top.length && now - keep.opened < 1000) return;
      keep.layout = new Set(top.map(slot => slot.slot));
      const button = top.find(slot => slot.slot === buttonSlot);
      keep.button = button?.itemId ?? null;
      if (button) this.keepLog(`AutoSell (neu): Verkaufen-Button in Reihe 4, Slot 9: ${plain(button.displayName) || button.itemId} (${button.itemId.replace(/^minecraft:/, "")})`, "behavior_log", 3_600_000);
      else this.keepLog("AutoSell (neu): In Reihe 4, Slot 9 des Verkaufsmenüs liegt kein Button; Items werden nur hineingeschoben", "warning", 600_000);
    }
    const layout = keep.layout;
    const inMenu = (itemId: string) => top.some(slot => slot.itemId === itemId && !layout.has(slot.slot));
    // Judge earlier shift clicks once the server could have sent an item back.
    for (const [slot, shift] of keep.shifts) {
      const age = now - shift.at;
      if (age < KEEP_CHECK_MS) continue;
      if (inMenu(shift.itemId)) { this.keepBounces.delete(shift.itemId); keep.shifts.delete(slot); continue; }
      const back = inventory.slots.find(item => item.slot === slot);
      if (back && back.itemId === shift.itemId && back.count >= shift.count) {
        keep.shifts.delete(slot);
        const bounces = (this.keepBounces.get(shift.itemId) ?? 0) + 1;
        if (bounces < KEEP_BOUNCES) { this.keepBounces.set(shift.itemId, bounces); continue; }
        this.keepBounces.delete(shift.itemId);
        this.keepRejected.set(shift.itemId, now + KEEP_REJECT_MS);
        this.keepLog(`AutoSell (neu): ${plain(back.displayName) || shift.itemId} wird vom Verkaufsmenü nicht angenommen; wird 10 Minuten übersprungen`, "behavior_log", KEEP_REJECT_MS);
        continue;
      }
      if (age >= KEEP_RECORD_MS) keep.shifts.delete(slot);
    }
    for (const [itemId, until] of this.keepRejected) if (until <= now) this.keepRejected.delete(itemId);
    const free = inventory.containerSlots.filter(slot => !layout.has(slot) && !top.some(item => item.slot === slot)).length;
    const button = top.find(slot => slot.slot === buttonSlot);
    const content = top.some(slot => !layout.has(slot.slot));
    if (content && button && button.itemId === keep.button
      && (now >= keep.nextClick || (!free && now - keep.lastClick >= KEEP_FULL_CLICK_MS))) {
      keep.lastClick = now; keep.nextClick = now + this.keepIntervalMs;
      // Items that were in flight are sold or come back; neither is a rejection.
      keep.shifts.clear();
      try { await this.game.click(menu, buttonSlot, "left"); }
      catch { if (this.keep === keep) keep.nextClick = this.clock() + KEEP_FULL_CLICK_MS; }
      return;
    }
    if (!free) return;
    const items = inventory.slots.filter(slot => player.has(slot.slot) && slot.count > 0 && !keep!.shifts.has(slot.slot)
      && !this.keepRejected.has(slot.itemId)).slice(0, free);
    if (!items.length) return;
    for (const item of items) keep.shifts.set(item.slot, { itemId: item.itemId, count: item.count, at: now });
    // All stacks in one go; the server owns what is accepted.
    const results = await Promise.allSettled(items.map(item => this.game.click(menu, item.slot, "transfer")));
    if (this.keep !== keep) return;
    const sent = this.clock();
    items.forEach((item, index) => {
      const shift = keep!.shifts.get(item.slot);
      if (!shift) return;
      if (results[index].status === "rejected") keep!.shifts.delete(item.slot);
      else shift.at = sent;
    });
  }

  private async closeOwned(menu: string): Promise<void> {
    const inventory = await this.game.inventory();
    if (inventory.menuId === menu && inventory.containerSlots.length) await this.game.close(menu);
  }

  private async cancelSell(): Promise<void> {
    const sale = this.sell; this.sell = null;
    if (sale?.menu) await this.closeOwned(sale.menu);
  }

  private async failSell(reason: string): Promise<void> {
    await this.cancelSell(); this.nextSell = this.clock();
    if (this.clock() - this.lastFailure >= 30_000) { this.lastFailure = this.clock(); this.emit({ type: "warning", message: `AutoSell: ${reason}; versuche es weiter` }); }
  }
}
