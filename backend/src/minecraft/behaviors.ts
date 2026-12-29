import { isBlockedAfkCommand, AFK_BLOCK_MESSAGE } from "../minecraft/slashCommands.js";
import { matchText, readMultiplier, tooltipText } from "../minecraft/sellMultipliers.js";
import { getSpawnerType, SPAWNER_INTERVAL_MAX_MINUTES, SPAWNER_TYPES } from "../minecraft/spawners.js";
import { ChatBudget, MANUAL_CHAT_LIMIT } from "../minecraft/chatBudget.js";
import { parseBalance, splitAmount, type PayShare } from "../minecraft/autoPay.js";

export type BehaviorConfig = { crouch_enabled?: boolean; auto_button?: "off" | "left" | "right"; autosell_enabled?: boolean;
  /** The /sell menu stays open: items are shifted in continuously and its sell button is clicked every interval. */
  autosell_interval_seconds?: number; spawner_type?: string; spawner_drop_items?: string[]; spawner_sell_items?: string[];
  /** Master switch of the spawner emptier: nothing spawner-related runs while false. */
  spawner_enabled?: boolean;
  /** "manual": only the Clean-Spawner button; "interval": also one complete emptying every spawner_interval_minutes. */
  spawner_mode?: "manual" | "interval"; spawner_interval_minutes?: number };
export type GameSlot = { slot: number; itemId: string; count: number; displayName: string; tooltipLines: string[] };
export type GameInventory = { menuId: string; title: string; containerSlots: number[]; playerSlots: number[]; slots: GameSlot[] };
export interface GameGateway {
  held(config: BehaviorConfig): Promise<void>;
  sneak(): Promise<void>;
  chat(text: string): Promise<void>;
  inventory(): Promise<GameInventory>;
  click(menu: string, slot: number, action: "transfer" | "drop" | "left"): Promise<void>;
  close(menu: string): Promise<void>;
  /** Asks a proxy that still waits for an earlier close to open its held-back menu (Bedrock). */
  releaseHeldMenus?(): Promise<void>;
  /** Right-click the nearest reachable spawner that is not in `skip` (or
   * `prefer` when it is reachable) and return its position key "x,y,z", or
   * null when none was clicked. `releaseSneak` briefly lifts held sneak for
   * this one click (only used when a sneaking click did not open it). */
  openSpawner(releaseSneak: boolean, skip?: ReadonlySet<string>, prefer?: string): Promise<string | null>;
}
export type BotOutput = (event: Record<string, unknown>) => void;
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
/** AutoSell: the sell button of the /sell menu (row 4, slot 9). */
export const KEEP_SELL_BUTTON_SLOT = 35;
/** Reopen delay after the kept /sell menu was closed (teleport, server, spawner). */
const KEEP_REOPEN_MS = 1500;
/** A shift click is judged after the server had time to correct a prediction. */
const KEEP_CHECK_MS = 400;
const KEEP_RECORD_MS = 2000;
/** A full menu is sold right away, but never faster than this. */
const KEEP_FULL_CLICK_MS = 250;
/** An inventory that stays unreadable this long is requested again. */
const KEEP_UNREADABLE_MS = 15_000;
/** A command waits at most this long for the running sale to finish. */
const KEEP_SETTLE_MS = 1000;
/** AutoSell continues this soon after a command (teleports reset it themselves). */
export const COMMAND_RESUME_MS = 500;
/** Without AutoSell a menu opened by a command is left alone this long. */
export const COMMAND_PAUSE_MS = 5000;
/** Auto Pay: after a menu was closed the server saves the inventory and pays out the last sale; commands wait this long. */
const PAY_SETTLE_MS = 1500;
/** A menu that opens in between (a late answer to /sell) is closed at most this often. */
const PAY_MAX_MENUS = 10;
/** /bal costs nothing: it is asked again when the server refuses or swallows it. */
const PAY_BALANCE_TRIES = 6, PAY_REFUSED_TRIES = 20;
/** Payments the server refused while it saved the inventory are no failed attempts, up to this many. */
const PAY_MAX_REFUSALS = 10;
/** Preparing (teleport, open menus) may take this long before the day is skipped. */
const PAY_START_LIMIT_MS = 180_000;
const PAY_BALANCE_TIMEOUT_MS = 5000;
/** Between the two /pay commands; the second one confirms the first. */
const PAY_GAP_MS = 1000;
/** Before /bal checks the result. */
const PAY_CHECK_MS = 2000;
/** Before a share is sent once more, a second /bal makes sure that it really did not go out. */
const PAY_RECHECK_MS = 3000;
/** Up to this much (or half of a small payment) may be missing; more means that the payment did not go through. */
const PAY_REST_LIMIT = 10_000n;
const PAY_MAX_ROUNDS = 3;
/**
 * One run through all receivers. Whoever gets everything that is left is paid
 * as before (command and confirmation, then a check). A share of the balance is
 * sent once and checked before it is sent again: two commands in a row could
 * pay it twice.
 */
type Payment = { label: string; shares: PayShare[]; amounts: bigint[] | null; index: number; startAt: number; deadline: number;
  step: "prepare" | "ask" | "balance" | "pay"; next: number; amount: string | null;
  /** Balance before the current receiver was paid. */ known: bigint; want: bigint; everything: boolean;
  sent: number; rounds: number; tries: number; menus: number; refusals: number;
  /** The server refused the last /bal, or the last /pay. */ balanceRefused: boolean; payRefused: boolean; rechecked: boolean; confirmed: boolean; failed: boolean; resumeSpawner: "manual" | "interval" | null };
type KeepShift = { itemId: string; count: number; at: number };
type Keep = { requested: number; menu: string | null; opened: number; layout: Set<number> | null; button: string | null;
  nextClick: number; lastClick: number; shifts: Map<number, KeepShift>; settling: number | null };
const plain = (text: string) => tooltipText(text).trim();
const teleportSuccess = (text: string) => /^(?:<(?:HugoSMP)>|\[HugoSMP\])?\s*(?:Du wurdest zu deinem Home .+ teleportiert!|[^:]+ hat deine Teleportations-Anfrage angenommen!|Du hast die Teleportations-Anfrage von .+ angenommen!)$/i.test(plain(text));

/** "Du hast Alex $1.200 gezahlt": the server's own word for it, which money coming in at the same time cannot hide. */
export function isPaymentReceipt(line: string, name: string, amount: bigint): boolean {
  const text = line.toLowerCase();
  if (!/^(?:\[hugosmp\]|<hugosmp>)?\s*du hast\b/.test(text) || /\?|bestätig|confirm|nicht|kein/.test(text)) return false;
  return text.includes(name.toLowerCase()) && (text.match(/\d[\d.]*/g) ?? []).some(digits => digits.replace(/\./g, "") === String(amount));
}

/** One serialized scheduler for both editions. Deadlines are finite and
 * independent of inventory traffic; transitions always clear stale ownership. */
export class AutomationBehaviors {
  private cfg: BehaviorConfig;
  private online = false;
  private readyAt = 0;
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
  private foreground: Foreground | null = null;
  private commandCredits = 3;
  private creditAt = 0;
  private generation = 0;
  private inventoryBlockedUntil = 0;
  private lastQueueWarning = -Infinity;
  private spawner: SpawnerJob | null = null;
  /** Next automatic emptying in interval mode. */
  private nextIntervalAt = 0;
  private spawnerWarnings = new Map<string, number>();
  /** Spawners in reach that turned out to be another type: position → skip until. */
  private wrongSpawners = new Map<string, number>();
  /** The /sell menu AutoSell keeps open (null while closed). */
  private keep: Keep | null = null;
  private nextKeepOpen = 0;
  private keepAnnounced = false;
  /** Since when the inventory could not be read (null = readable). */
  private unreadableSince: number | null = null;
  /** The daily Auto Pay; everything else waits while it runs. */
  private payment: Payment | null = null;
  private keepLogs = new Map<string, number>();
  /** False when the gateway records chat into a budget it shares with us. */
  private readonly ownBudget: boolean;

  constructor(config: BehaviorConfig, private game: GameGateway, private emit: BotOutput, private clock = Date.now, budget?: ChatBudget) {
    this.cfg = { ...config };
    this.chatBudget = budget ?? new ChatBudget(clock);
    this.ownBudget = !budget;
  }

  async configure(config: BehaviorConfig): Promise<void> {
    const enabledChanged = !!config.autosell_enabled !== !!this.cfg.autosell_enabled;
    const changed = enabledChanged || config.autosell_interval_seconds !== this.cfg.autosell_interval_seconds;
    const wasInterval = this.spawnerInterval, previousMinutes = this.cfg.spawner_interval_minutes;
    if (config.spawner_type !== this.cfg.spawner_type) this.wrongSpawners.clear();
    this.cfg = { ...config };
    await this.game.held(this.cfg);
    if (!this.cfg.autosell_enabled) await this.cancelKeep();
    if (enabledChanged) this.keepAnnounced = false;
    if (changed) {
      this.nextKeepOpen = this.clock();
      if (this.keep) this.keep.nextClick = Math.min(this.keep.nextClick, this.clock() + this.keepIntervalMs);
    }
    // Switching the interval on (or changing it) empties right away, then every interval.
    if (this.spawnerInterval && (!wasInterval || previousMinutes !== config.spawner_interval_minutes)) this.nextIntervalAt = this.clock();
    if (this.spawner && !this.spawnerActive) await this.stopSpawner("Spawner emptier turned off; menu closed");
  }

  /** Menu id of the kept /sell menu while it is open (auto button may keep working there). */
  get keptMenu(): string | null { return this.keep?.menu ?? null; }
  private get keepIntervalMs(): number { return Math.max(250, (this.cfg.autosell_interval_seconds ?? 60) * 1000); }

  /** The spawner emptier is switched on and has a spawner type. */
  get spawnerActive(): boolean { return !!this.cfg.spawner_enabled && !!this.cfg.spawner_type; }
  get spawnerInterval(): boolean { return this.spawnerActive && this.cfg.spawner_mode === "interval"; }
  private get spawnerIntervalMs(): number {
    return Math.min(SPAWNER_INTERVAL_MAX_MINUTES, Math.max(1, Math.round(this.cfg.spawner_interval_minutes ?? 15))) * 60_000;
  }
  async spawned(): Promise<void> {
    this.online = true;
    this.transition();
    await this.game.held(this.cfg);
  }

  joining(): void { this.online = false; this.resetTasks(); }

  transition(): void {
    this.resetTasks();
    this.readyAt = this.clock() + 2000;
    this.nextKeepOpen = this.readyAt;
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
        this.emit({ type: "warning", message: "Command queue is full; further commands are dropped for now" });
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
    const payment = this.payment;
    if (payment?.step === "balance" && payment.amount === null) payment.amount = parseBalance(plain(message));
    if (payment?.sent && isPaymentReceipt(plain(message), payment.shares[payment.index].name, payment.want)) payment.confirmed = true;
    if (teleportSuccess(message)) { this.scheduleSneak(); this.nextSneak = 0; }
    if (/^(?:\[HugoSMP\]\s*)?Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird[.!]?$/i.test(plain(message))) {
      this.resetTasks(); this.inventoryBlockedUntil = this.clock() + 2000;
      this.readyAt = this.inventoryBlockedUntil; this.nextKeepOpen = this.readyAt;
      if (payment) {
        // Paying everything can be repeated at once: a second command finds no money left. A share is checked first.
        if (payment.step === "pay" && payment.sent && payment.everything && payment.refusals < PAY_MAX_REFUSALS) { payment.sent--; payment.refusals++; }
        else if (payment.step === "balance") payment.balanceRefused = true;
        else if (payment.sent) payment.payRefused = true;
      }
    }
  }

  private scheduleSneak(): void {
    const due = this.clock() + 3000;
    if (due - (this.sneakChecks.at(-1) ?? -Infinity) >= 50) this.sneakChecks.push(due);
    if (this.sneakChecks.length > 64) this.sneakChecks.shift();
  }

  private resetTasks(): void { this.generation++; this.foreground = null; this.spawner = null; this.keep = null; }

  /** Idle bots without automation skip the tick entirely. */
  needsTick(): boolean {
    if (!this.online) return false;
    const now = this.clock();
    return !!this.payment || !!this.commands.length || !!this.quietCommands.length || !!this.foreground || !!this.spawner || this.spawnerInterval
      || (!!this.cfg.crouch_enabled && (now >= this.nextSneak || (this.sneakChecks[0] ?? Infinity) <= now))
      || !!this.cfg.autosell_enabled;
  }

  /** Auto Pay is running: no other command, menu or click may interfere. */
  get paying(): boolean { return this.payment !== null; }
  get hasForegroundWork(): boolean { return this.payment !== null || this.commands.length > 0 || this.foreground !== null || this.spawner !== null; }
  get ownsInteraction(): boolean { return this.hasForegroundWork || this.clock() < this.manualUntil; }
  /** A manual command/menu takes over; a running spawner run is dropped. */
  cancelForeground(): void { this.commands.length = 0; this.resetTasks(); }

  dispose(): void {
    this.online = false; this.resetTasks(); this.payment = null; this.commands.length = 0; this.quietCommands.length = 0; this.sneakChecks.length = 0;
  }

  async tick(): Promise<void> {
    const now = this.clock();
    if (!this.online) return;
    while (this.sneakChecks.length && this.sneakChecks[0] <= now) { this.sneakChecks.shift(); this.checkSneak(); }
    if (this.cfg.crouch_enabled && now >= this.nextSneak) {
      try { await this.game.sneak(); this.nextSneak = now + 30 * 60_000; }
      catch { this.nextSneak = now + 1000; } // Checks are intentionally silent.

    }
    if (this.payment) { await this.tickPayment(this.payment, now); return; }
    if (this.quietCommands.length && now >= this.readyAt && this.creditReady(now)) {
      // Sent alongside whatever runs (an open spawner menu stays open).
      const text = this.quietCommands.shift()!;
      try { await this.dispatch(text); this.emit({ type: "behavior_log", message: `Command dispatched: ${text}` }); }
      catch (error) { this.emit({ type: "warning", message: `Command ${text} failed:  ${error instanceof Error ? error.message : String(error)}` }); }
    }
    if (this.commands.length) {
      const command = this.commands[0];
      if (!this.creditReady(now)) return;
      // A running sale is finished first, then the command goes out and
      // AutoSell continues right after it.
      if (!await this.settleSale()) return;
      if (this.commands[0] !== command) return;
      this.commands.shift();
      try { await this.runCommand(command); }
      catch (error) {
        this.emit({ type: "warning", message: `Command ${command.text ?? command.type} failed:  ${error instanceof Error ? error.message : String(error)}. After a timeout, check the server's answer before sending it again.` });
      }
      return;
    }
    if (now < this.inventoryBlockedUntil) return;
    const paused = now >= this.pauseStart && now < this.pauseEnd;
    if (paused) { await this.cancelKeep(); return; }
    if (now < this.readyAt) return;
    if (this.foreground) { await this.tickForeground(now); return; }
    if (this.spawner) { await this.tickSpawner(now); return; }
    if (this.spawnerInterval && now >= this.nextIntervalAt && now >= this.manualUntil) {
      // One complete emptying per interval; AutoSell waits only while it runs.
      this.nextIntervalAt = now + this.spawnerIntervalMs;
      await this.startSpawner(false);
      return;
    }
    if (!this.cfg.autosell_enabled || now < this.manualUntil) return;
    await this.tickKeep(now);
  }

  private creditReady(now: number): boolean {
    if (!this.creditAt) this.creditAt = now;
    const credits = Math.floor((now - this.creditAt) / 1500);
    if (credits > 0) { this.commandCredits = Math.min(3, this.commandCredits + credits); this.creditAt += credits * 1500; }
    return this.commandCredits >= 1;
  }

  private async dispatch(text: string, automatic = false): Promise<void> {
    if (automatic && text !== "/sell") throw new Error("Automatic commands are limited to /sell");
    if (isBlockedAfkCommand(text)) { this.emit({ type: "warning", message: AFK_BLOCK_MESSAGE }); throw new Error("/afk is blocked"); }
    await this.game.chat(text);
    if (this.ownBudget) this.chatBudget.record();
    if (!automatic) this.commandCredits--;
  }

  private async runCommand(command: { type: string; text?: string }): Promise<void> {
    const generation = this.generation;
    this.foreground = null;
    this.spawner = null;
    this.keep = null;
    const inventory = await this.game.inventory().catch(error => {
      // Typed commands need no inventory snapshot. Keep menu-dependent tasks
      // strict, but don't discard /home etc. during an inventory resync.
      if (command.type === "chat") return { menuId: "", containerSlots: [] };
      throw error;
    });
    if (inventory.containerSlots.length) await this.game.close(inventory.menuId);
    this.pauseForCommand();
    if (command.type === "read_sell_multipliers") {
      await this.dispatch("/sellmulti");
      if (generation !== this.generation) return;
      const now = this.clock();
      this.foreground = { kind: "multipliers", deadline: now + 10_000, opened: null, menu: null, previousMenu: inventory.menuId, next: now };
    } else if (command.type === "clean_spawner") {
      await this.startSpawner(true, inventory.menuId);
    } else if (command.text) {
      await this.dispatch(command.text);
      this.pauseForCommand();
      if (/^\/(?:tpaccept|tpyes)(?:\s|$)/i.test(command.text)) this.scheduleSneak();
      this.emit({ type: "behavior_log", message: `Command dispatched: ${command.text}` });
    }
  }

  /** AutoSell continues right after a command; otherwise its menu stays open for a while. */
  private pauseForCommand(): void {
    const now = this.clock();
    this.manualUntil = now + (this.cfg.autosell_enabled ? COMMAND_RESUME_MS : COMMAND_PAUSE_MS);
    if (this.cfg.autosell_enabled) this.nextKeepOpen = Math.min(this.nextKeepOpen, this.manualUntil);
  }

  /** Finishes the running sale before a command: whatever lies in the open
   * /sell menu is sold with one last click. True once the command may be sent
   * (the menu is empty, was never open, or the server did not answer in time). */
  async settleSale(): Promise<boolean> {
    const keep = this.keep;
    if (!keep?.menu || !keep.layout) return true;
    let inventory: GameInventory;
    try { inventory = await this.game.inventory(); } catch { return true; }
    if (this.keep !== keep || inventory.menuId !== keep.menu) return true;
    const now = this.clock(), layout = keep.layout;
    const container = new Set(inventory.containerSlots);
    const top = inventory.slots.filter(slot => container.has(slot.slot) && slot.count > 0);
    if (keep.settling !== null) return now >= keep.settling || !top.some(slot => !layout.has(slot.slot));
    const buttonSlot = inventory.containerSlots[KEEP_SELL_BUTTON_SLOT];
    const button = top.find(slot => slot.slot === buttonSlot);
    // Stacks shifted in a moment ago are sold too, even before the server showed them.
    const content = top.some(slot => !layout.has(slot.slot)) || [...keep.shifts.values()].some(shift => now - shift.at < KEEP_CHECK_MS);
    if (!content || !button || button.itemId !== keep.button) return true;
    keep.settling = now + KEEP_SETTLE_MS;
    try { await this.game.click(keep.menu, buttonSlot, "left"); } catch { return true; }
    return false;
  }

  // --- Auto Pay --------------------------------------------------------------

  /** Asks for the balance in `delayMs` and pays all of it, split between `shares` (together 100 %). */
  startPayment(shares: PayShare[], delayMs = 0, label = "Auto Pay"): void {
    if (this.payment) { this.emit({ type: "warning", message: `${label}: another payment is still running; nothing is paid` }); return; }
    if (!shares.length) return;
    const startAt = this.clock() + Math.max(0, delayMs);
    this.payment = { label, shares, amounts: null, index: 0, startAt, deadline: startAt + PAY_START_LIMIT_MS, step: "prepare", next: 0, amount: null,
      known: 0n, want: 0n, everything: false, sent: 0, rounds: 0, tries: 0, menus: 0, refusals: 0, balanceRefused: false, payRefused: false, rechecked: false, confirmed: false, failed: false, resumeSpawner: null };
    if (this.cfg.autosell_enabled) this.emit({ type: "behavior_log", message: `${label}: AutoSell is paused until the payment is through` });
  }

  /** Everything paused for the payment continues where it left off. */
  private endPayment(payment: Payment, message: string, type: "warning" | "behavior_log" = "warning"): void {
    if (this.payment !== payment) return;
    this.payment = null;
    this.emit({ type, message: `${payment.label}: ${message}` });
    const now = this.clock();
    this.nextKeepOpen = Math.max(this.readyAt, now + COMMAND_RESUME_MS);
    if (payment.resumeSpawner === "interval") this.nextIntervalAt = now;
    else if (payment.resumeSpawner === "manual") this.enqueue("clean_spawner");
  }

  /** Prepares the next receiver with a share, or ends the run. */
  private nextReceiver(payment: Payment, balance: bigint): void {
    const amounts = payment.amounts!;
    while (payment.index < amounts.length && amounts[payment.index] === 0n) payment.index++;
    if (payment.index >= amounts.length) {
      const names = payment.shares.length > 1 ? "all players" : payment.shares[0].name;
      if (payment.failed) this.endPayment(payment, `not everything could be paid; $${balance} left on this account`);
      else this.endPayment(payment, `paid to ${names}; $${balance} left on this account`, "behavior_log");
      return;
    }
    // Money that came in meanwhile goes to the last receiver, but never the share of someone who could not be paid.
    const last = payment.index === amounts.length - 1 && !payment.failed;
    const want = last ? balance : amounts[payment.index];
    if (want === 0n) { payment.index++; this.nextReceiver(payment, balance); return; }
    if (want > balance) { this.endPayment(payment, `only $${balance} is left; ${payment.shares[payment.index].name} is not paid`); return; }
    Object.assign(payment, { known: balance, want, everything: want === balance, sent: 0, rounds: 1, rechecked: false, confirmed: false, step: "pay" });
  }

  /** The answer to the /bal after a payment. */
  private checkReceiver(payment: Payment, balance: bigint, now: number): void {
    const { name, percent } = payment.shares[payment.index];
    const limit = payment.want / 2n < PAY_REST_LIMIT ? payment.want / 2n : PAY_REST_LIMIT;
    if (payment.confirmed || balance <= payment.known - payment.want + limit) {
      if (payment.shares.length > 1) this.emit({ type: "behavior_log", message: `${payment.label}: $${payment.want} (${percent} %) paid to ${name}` });
      payment.index++;
      this.nextReceiver(payment, balance);
      return;
    }
    if (!payment.everything && !payment.rechecked) {
      payment.rechecked = true;
      Object.assign(payment, { step: "ask", amount: null, next: now + PAY_RECHECK_MS, deadline: now + PAY_RECHECK_MS + PAY_START_LIMIT_MS });
      return;
    }
    // The server was only busy saving the inventory: the same command again, without counting it.
    if (payment.payRefused && payment.refusals++ < PAY_MAX_REFUSALS) payment.rounds--;
    if (payment.rounds >= PAY_MAX_ROUNDS) {
      const alone = payment.shares.length === 1;
      if (alone) { this.endPayment(payment, `gave up after ${payment.rounds} attempts; $${balance} is still on this account`); return; }
      this.emit({ type: "warning", message: `${payment.label}: $${payment.want} could not be paid to ${name} after ${payment.rounds} attempts` });
      payment.failed = true;
      payment.index++;
      this.nextReceiver(payment, balance);
      return;
    }
    payment.rounds++;
    // The second command of a share is its confirmation, not a new attempt worth a warning.
    if (payment.everything) this.emit({ type: "warning", message: `${payment.label}: $${balance} is still on this account; trying again (${payment.rounds}/${PAY_MAX_ROUNDS})` });
    Object.assign(payment, { known: balance, ...(payment.everything ? { want: balance } : {}), sent: 0, rechecked: false, step: "pay" });
  }

  private async tickPayment(payment: Payment, now: number): Promise<void> {
    if (now < payment.next || now < this.inventoryBlockedUntil) return;
    if (payment.step === "balance") {
      const { amount, amounts } = payment;
      if (amount === null) {
        if (now < payment.deadline && !payment.balanceRefused) return;
        if (++payment.tries < (payment.balanceRefused ? PAY_REFUSED_TRIES : PAY_BALANCE_TRIES)) {
          Object.assign(payment, { step: "ask", balanceRefused: false, deadline: now + PAY_START_LIMIT_MS });
          return;
        }
        this.endPayment(payment, amounts ? "no answer to /bal, so the result could not be checked" : "no answer to /bal; nothing is paid");
        return;
      }
      if (amount === "unreadable") { this.endPayment(payment, `the balance has an unknown format; ${amounts ? "the result could not be checked" : "nothing is paid"}`); return; }
      const balance = BigInt(amount);
      payment.tries = 0;
      if (!amounts) {
        if (!balance) { this.endPayment(payment, "the balance is 0; nothing to pay", "behavior_log"); return; }
        payment.amounts = splitAmount(balance, payment.shares);
        this.nextReceiver(payment, balance);
      } else this.checkReceiver(payment, balance, now);
      if (this.payment !== payment || now < payment.next) return;
    }
    if (payment.step === "pay" && payment.sent === (payment.everything ? 2 : 1)) {
      // The money should be gone: ask again whether it really is.
      payment.step = "ask"; payment.amount = null; payment.deadline = now + PAY_START_LIMIT_MS;
    }
    if (payment.step !== "pay" && now >= payment.deadline) {
      this.endPayment(payment, payment.amounts ? "the account was not ready; the payment was stopped" : "the account was not ready; nothing is paid");
      return;
    }
    if (payment.step === "prepare") {
      if (now < this.readyAt || now < this.inventoryBlockedUntil) return;
      if (this.foreground) { await this.tickForeground(now); return; }
      if (this.spawner) { payment.resumeSpawner = this.spawner.manual ? "manual" : "interval"; await this.stopSpawner(); return; }
      if (!await this.settleSale()) return;
      this.keep = null;
      const inventory = await this.game.inventory().catch(() => null);
      if (inventory?.containerSlots.length) await this.game.close(inventory.menuId).catch(() => {});
      payment.step = "ask";
      payment.next = Math.max(payment.startAt, this.clock() + PAY_SETTLE_MS);
      return;
    }
    // Nothing may be open while money is moved: a late answer to /sell would make the server refuse the command.
    if (payment.menus < PAY_MAX_MENUS) {
      const inventory = await this.game.inventory().catch(() => null);
      if (this.payment !== payment) return;
      if (inventory?.containerSlots.length) {
        payment.menus++;
        await this.game.close(inventory.menuId).catch(() => {});
        payment.next = this.clock() + PAY_SETTLE_MS;
        return;
      }
    }
    // Paused selling leaves plenty of room; this only guards against a spam kick.
    if (!this.chatBudget.allows(MANUAL_CHAT_LIMIT)) return;
    const text = payment.step === "ask" ? "/bal" : `/pay ${payment.shares[payment.index].name} ${payment.want} confirm`;
    // Set first: the answer can arrive before the send call returns.
    if (payment.step === "ask") { payment.step = "balance"; payment.deadline = now + PAY_BALANCE_TIMEOUT_MS; }
    else { payment.sent++; payment.payRefused = false; payment.next = now + (payment.everything && payment.sent === 1 ? PAY_GAP_MS : PAY_CHECK_MS); }
    // Typed commands keep their own allowance and go out right after the payment.
    this.commandCredits++;
    try { await this.dispatch(text); }
    catch (error) { this.endPayment(payment, `${text} could not be sent: ${error instanceof Error ? error.message : String(error)}`); return; }
    this.emit({ type: "behavior_log", message: `Command dispatched: ${text}` });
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
      this.emit({ type: "warning", message: `Desmo: SELL MULTI could not be read completely (10s timeout); ${this.describeMultiplierMenu(inventory, task)}; incomplete results are not shown` });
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
    if (!inventory.containerSlots.length || inventory.menuId === task.previousMenu) return "no menu open";
    const entries = this.multiplierEntries(inventory);
    const bounded = (text: string) => Array.from(plain(text).replace(/[\r\n]/g, " ")).slice(0, 160).join("");
    let detail = `title ${JSON.stringify(bounded(inventory.title))}; ${inventory.containerSlots.length} GUI slots; complete tooltips ${entries.filter(Boolean).length}/9`;
    const first = entries.findIndex(entry => !entry);
    const slot = first >= 0 ? inventory.slots.find(item => item.slot === inventory.containerSlots[first]) : undefined;
    if (first >= 0) detail += slot ? `; slot ${first + 1}: name ${JSON.stringify(bounded(slot.displayName))}, lore ${JSON.stringify(slot.tooltipLines.slice(0, 6).map(bounded))}` : `; slot ${first + 1} empty`;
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
      this.emit({ type: "warning", message: this.cfg.spawner_enabled ? "Spawner: no spawner type selected in the settings"
        : "Spawner: the spawner emptier is turned off in the settings" });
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
      const reason = skip.size ? `no ${label} spawner in reach (${skip.size} other spawner${skip.size === 1 ? "" : "s"} checked)` : "no spawner in reach";
      if (manual) this.emit({ type: "warning", message: `Spawner: ${reason}` });
      else this.spawnerWarning(`Spawner: ${reason}; next try at the next interval`);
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
      return { kind: "idle", reason: "Spawner: inventory is full; cannot take drop items out of the spawner" };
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
        this.emit({ type: "behavior_log", message: "Spawner menu was closed; run ended" });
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
        this.spawnerWarning("Spawner: the spawner menu did not open", 0);
        return;
      }
      job.next = now + 100;
      return;
    }
    if (job.menu && job.menu !== inventory.menuId) { this.spawnerEnded(); return; }
    if (!job.menu) {
      job.menu = inventory.menuId; job.opened = now;
      this.emit({ type: "behavior_log", message: job.manual ? "Spawner opened; run started" : "Spawner opened; interval emptying started" });
    }
    if (now >= job.deadline) {
      await this.game.close(inventory.menuId); this.spawnerEnded();
      this.emit({ type: "behavior_log", message: "Spawner: run ended after 2 minutes (it produces faster than it can be emptied); menu closed" });
      return;
    }
    const fingerprint = inventory.slots.map(slot => `${slot.slot}:${slot.itemId}:${slot.count}`).join("|");
    if (job.pending) {
      if (fingerprint === job.pending.fingerprint) {
        if (now - job.pending.at < SPAWNER_CONFIRM_MS) { job.next = now + 100; return; }
        if (++job.misses >= 5) {
          await this.game.close(inventory.menuId);
          this.spawnerEnded();
          this.spawnerWarning("Spawner: the server does not react to clicks; menu closed", 0);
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
      this.emit({ type: "behavior_log", message: `Spawner at ${job.position} is a ${foreign.type} spawner, not a ${label} spawner (contains ${foreign.item.replace(/^minecraft:/, "")}); looking for another one` });
      await this.startSpawner(job.manual);
      return;
    }
    const action = this.spawnerAction(inventory, job, now);
    if (action.kind === "idle") {
      if (action.reason) this.spawnerWarning(action.reason);
      await this.game.close(inventory.menuId); this.spawnerEnded();
      this.emit({ type: "behavior_log", message: job.actions ? "Spawner emptied; menu closed" : "Spawner: nothing to do; menu closed" });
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

  // --- AutoSell ----------------------------------------------------------------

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
   * away when the menu is full. A closed menu is reopened. Every item is
   * shifted, also one the menu sent back before. */
  private async tickKeep(now: number): Promise<void> {
    const generation = this.generation;
    let inventory: GameInventory;
    try { inventory = await this.game.inventory(); this.unreadableSince = null; }
    catch (error) {
      // Still synchronizing. If that lasts, opening /sell makes the server send everything again.
      this.unreadableSince ??= now;
      if (now - this.unreadableSince < KEEP_UNREADABLE_MS) return;
      this.keepLog(`AutoSell: inventory cannot be read (${error instanceof Error ? error.message : String(error)}); requesting it again through /sell`, "warning", 600_000);
      inventory = { menuId: "", title: "", containerSlots: [], playerSlots: [], slots: [] };
    }
    if (generation !== this.generation || !this.cfg.autosell_enabled) return;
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
        this.keepLog("AutoSell: the sell menu did not answer in time; still trying", "warning", 600_000);
        await this.game.releaseHeldMenus?.();
        return;
      }
      if (now < this.nextKeepOpen) return;
      // Reopening never outruns the server's chat spam limit.
      if (!this.chatBudget.allows()) { this.nextKeepOpen = now + this.chatBudget.waitMs(); return; }
      const request: Keep = { requested: now, menu: null, opened: 0, layout: null, button: null, nextClick: 0, lastClick: -Infinity, shifts: new Map(), settling: null };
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
        // A sell menu from before a teleport/reset, or one a command opened
        // (/ec, /ah): nothing is ever shifted into it. Close it and go on.
        this.keep = null;
        await this.game.close(inventory.menuId).catch(() => {});
        this.nextKeepOpen = Math.max(this.nextKeepOpen, this.clock() + COMMAND_RESUME_MS);
        return;
      }
      keep = this.keep = { requested: keep?.requested ?? now, menu: inventory.menuId, opened: now, layout: null, button: null,
        nextClick: now + this.keepIntervalMs, lastClick: -Infinity, shifts: new Map(), settling: null };
      if (!this.keepAnnounced) {
        this.keepAnnounced = true;
        this.emit({ type: "behavior_log", message: `AutoSell: the sell menu stays open; items are moved in continuously, sell button every ${this.keepIntervalMs / 1000}s` });
      }
    }
    const menu = inventory.menuId;
    const container = new Set(inventory.containerSlots);
    const player = new Set(inventory.playerSlots);
    const top = inventory.slots.filter(slot => container.has(slot.slot) && slot.count > 0);
    const buttonSlot = inventory.containerSlots[KEEP_SELL_BUTTON_SLOT];
    if (!keep.layout) {
      // The menu's own items (button, glass panes) arrive after the open packet.
      const button = top.find(slot => slot.slot === buttonSlot);
      if (!button) {
        if (now - keep.opened < 1000) return;
        // Not the sell menu (e.g. a chest opened by a command): shift nothing into it.
        this.keep = null; this.nextKeepOpen = now + 5000;
        this.keepLog(`AutoSell: no sell button in row 4, slot 9 of the opened menu; menu closed, still trying (title ${JSON.stringify(plain(inventory.title).slice(0, 60))}, ${inventory.containerSlots.length} slots, filled: ${top.slice(0, 12).map(slot => `${slot.slot}=${slot.itemId.replace(/^minecraft:/, "")}`).join(", ") || "none"})`, "warning", 600_000);
        await this.game.close(menu).catch(() => {});
        return;
      }
      keep.layout = new Set(top.map(slot => slot.slot));
      keep.button = button.itemId;
      this.keepLog(`AutoSell: sell button in row 4, slot 9: ${plain(button.displayName) || button.itemId} (${button.itemId.replace(/^minecraft:/, "")})`, "behavior_log", 3_600_000);
    }
    const layout = keep.layout;
    const inMenu = (itemId: string) => top.some(slot => slot.itemId === itemId && !layout.has(slot.slot));
    // A slot is shifted again once the server answered the previous click
    // (accepted, or the item came back) instead of every tick in between.
    for (const [slot, shift] of keep.shifts) {
      const age = now - shift.at;
      if (age < KEEP_CHECK_MS) continue;
      const back = inventory.slots.find(item => item.slot === slot);
      if (inMenu(shift.itemId) || (back && back.itemId === shift.itemId && back.count >= shift.count) || age >= KEEP_RECORD_MS) keep.shifts.delete(slot);
    }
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
    const items = inventory.slots.filter(slot => player.has(slot.slot) && slot.count > 0 && !keep!.shifts.has(slot.slot)).slice(0, free);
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
}
