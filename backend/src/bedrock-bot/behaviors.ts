//! Behavior engine for the Bedrock bot: the periodic tick loop plus the
//! task-interrupt system, mirroring the Azalea bot's behavior model so the
//! Node backend gets the same events regardless of edition.
//!
//! AutoSell and the spawner emptier run in the scheduler shared with Java
//! (minecraft/behaviors.ts). A command first lets the running sale finish, then
//! goes out, and selling continues right after it. Tasks run one at a time, so
//! no two Minecraft actions race each other.

import { emit, type BehaviorConfig, type Config, type OutEvent } from "./protocol.js";
import type { PayShare } from "../minecraft/autoPay.js";
import { BotSender } from "./send.js";
import { BedrockInventory } from "./inventory.js";
import { BedrockAutoButton } from "./autoButton.js";
import { AutomationBehaviors, COMMAND_PAUSE_MS, COMMAND_RESUME_MS } from "../minecraft/behaviors.js";

/** Emit a heartbeat at most this often. */
const HEARTBEAT_INTERVAL_MS = 15000;
const SPAWN_STABILIZE_MS = 250;
const TELEPORT_STABILIZE_MS = 100;
const TELEPORT_COMMAND_GUARD_MS = 750;
const CHAT_COMMAND_GUARD_MS = 100;
const INVENTORY_BUSY_DELAY_MS = 250;

type ForegroundTask =
  | { kind: "command"; text: string }
  | { kind: "sell_multipliers" }
  | { kind: "clean_spawner" };

function isTeleportCommand(text: string): boolean {
  const command = text.trim().match(/^\/([^\s]+)/)?.[1]?.toLowerCase();
  return !!command && [
    "home", "spawn", "warp", "server", "hub", "lobby", "back", "rtp", "wild",
    "tp", "tpa", "tpahere", "tphere", "tpaccept", "tpyes", "is", "island", "skyblock",
  ].includes(command);
}

function isInventoryBusyMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (lower.includes("inventar") || lower.includes("inventory")) && (
    (lower.includes("gespeichert") && lower.includes("geladen")) ||
    lower.includes("saved or loaded") ||
    lower.includes("saving or loading") ||
    lower.includes("being saved") ||
    lower.includes("being loaded")
  );
}

export class BehaviorState {
  private sender: BotSender;
  readonly inventory: BedrockInventory;
  readonly autoButton: BedrockAutoButton;
  private nextCrouchCheckAt = 0;
  private teleportCrouchChecks: number[] = [];
  private manualAutosellPauseUntil = 0;
  private cfg: BehaviorConfig;
  private cleaner: AutomationBehaviors;
  private cleanerBusy = false;
  /** Whether the shared scheduler currently sells (off during a restart pause). */
  private cleanerSells = false;
  /** The sale running when a command came in is finished; the command may go out. */
  private saleSettled = false;

  private spawned = false;
  private lastHeartbeatAt = 0;
  private restartPauseStart = 0;
  private restartPauseEnd = 0;
  private automationReadyAt = Number.POSITIVE_INFINITY;

  private manualQueue: ForegroundTask[] = [];
  private quietCommands: string[] = [];
  private queue: ForegroundTask[] = [];

  private sneaking = false;
  private serverSneaking: boolean | null = null;
  private crouchResyncGraceUntil = 0;
  private crouchResyncPending = false;

  constructor(config: Config, sender: BotSender) {
    this.sender = sender;
    this.inventory = new BedrockInventory(sender);
    this.autoButton = new BedrockAutoButton(sender, this.inventory, config.version || "1.26.60");
    this.autoButton.configure(config.auto_button);
    sender.mouseInput = () => this.cleaner.paying ? {} : this.autoButton.tick(Date.now());
    this.pauseAutosell(config.autosell_pause_after_ms ?? 0, config.autosell_resume_after_ms ?? 0);
    this.cfg = {
      crouch_enabled: config.crouch_enabled ?? false,
      auto_button: config.auto_button ?? "off",
      autosell_enabled: config.autosell_enabled ?? false,
      autosell_interval_seconds: config.autosell_interval_seconds ?? 60,
      spawner_type: config.spawner_type,
      spawner_drop_items: config.spawner_drop_items,
      spawner_sell_items: config.spawner_sell_items,
      spawner_enabled: config.spawner_enabled,
      spawner_mode: config.spawner_mode,
      spawner_interval_minutes: config.spawner_interval_minutes,
    };
    this.cleaner = new AutomationBehaviors(this.cleanerConfig(), {
      held: async () => {}, sneak: async () => {},
      chat: async text => {
        // AutoSell's own /sell: the menu answering it belongs to automation.
        if (text === "/sell") this.inventory.request(Date.now());
        this.sender.command(text);
      },
      inventory: async () => this.inventory.snapshot(id => this.autoButton.itemName(id)),
      click: async (menu, slot, action) => this.inventory.clickMenu(menu, slot, action),
      close: async menu => this.inventory.closeMenu(menu),
      releaseHeldMenus: async () => this.inventory.releaseHeldMenus(),
      // Held sneak keeps running in onTick; it is lifted for one click only
      // when the server ignored a sneaking click.
      openSpawner: async (releaseSneak, skip, prefer) => this.autoButton.openNearestSpawner(releaseSneak && !!this.cfg.crouch_enabled, skip, prefer),
    }, event => emit(event as OutEvent), Date.now, sender.chatBudget);
  }

  private cleanerConfig() { return { spawner_type: this.cfg.spawner_type, spawner_enabled: this.cfg.spawner_enabled, spawner_mode: this.cfg.spawner_mode,
    spawner_interval_minutes: this.cfg.spawner_interval_minutes, crouch_enabled: this.cfg.crouch_enabled,
    spawner_drop_items: this.cfg.spawner_drop_items, spawner_sell_items: this.cfg.spawner_sell_items,
    autosell_enabled: this.cleanerSells, autosell_interval_seconds: this.cfg.autosell_interval_seconds }; }

  private cancelCleaner(): void { this.autoButton.cancelSpawner(); this.cleaner.cancelForeground(); }

  pauseAutosell(afterMs: number, resumeMs: number): void {
    const now = Date.now();
    this.restartPauseStart = now + afterMs;
    this.restartPauseEnd = now + resumeMs;
  }

  updateConfig(cfg: BehaviorConfig): void {
    const wasCrouch = this.cfg.crouch_enabled;
    this.cfg = { ...cfg };
    this.cleanerSells = !!cfg.autosell_enabled && !this.sellRestartPaused(Date.now());
    void this.cleaner.configure(this.cleanerConfig());
    this.autoButton.configure(cfg.auto_button);
    if (!cfg.autosell_enabled) this.inventory.interrupt();
    // Apply crouch changes immediately rather than waiting for the next tick.
    if (this.cfg.crouch_enabled && !wasCrouch) this.applyCrouch(true);
    if (!this.cfg.crouch_enabled && wasCrouch) this.applyCrouch(false);
  }

  markSpawned(): void {
    void this.cleaner.spawned();
    const now = Date.now();
    this.spawned = true;
    this.automationReadyAt = now + SPAWN_STABILIZE_MS;
    this.crouchResyncPending = true;
    this.serverSneaking = null;
  }

  markJoining(): void {
    this.cancelCleaner(); this.cleaner.joining();
    this.autoButton.reset();
    this.inventory.reset();
    this.spawned = false;
    this.crouchResyncPending = true;
    this.serverSneaking = null;
    this.automationReadyAt = Number.POSITIVE_INFINITY;
  }

  markTeleported(): void {
    this.cancelCleaner(); this.cleaner.transition();
    this.autoButton.teleported();
    this.scheduleTeleportCrouchCheck(Date.now());
    this.inventory.interrupt();
    this.spawned = true;
    this.automationReadyAt = Date.now() + TELEPORT_STABILIZE_MS;
    this.crouchResyncPending = true;
    this.serverSneaking = null;
  }

  // --- Foreground task enqueue (called from stdin command handling) ---

  enqueueChat(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (this.manualQueue.length >= 32) { emit({ type: "warning", message: "Command queue is full" }); return; }
    this.manualQueue.push({ kind: "command", text: trimmed });
  }
  enqueueCleanSpawner(): void {
    if (this.queue.some(task => task.kind === "clean_spawner") || this.cleaner.hasForegroundWork || this.cleanerBusy) return;
    this.queue.push({ kind: "clean_spawner" });
  }
  /** Informational command that must not close menus or pause anything. */
  enqueueQuietCommand(text: string): void {
    if (!this.quietCommands.includes(text) && this.quietCommands.length < 8) this.quietCommands.push(text);
  }
  startPayment(shares: PayShare[], delayMs: number, label?: string): void { this.cleaner.startPayment(shares, delayMs, label); }
  enqueueSellMultipliers(): void {
    if (this.manualQueue.some(task => task.kind === "sell_multipliers")) return;
    this.manualQueue.push({ kind: "sell_multipliers" });
  }

  // --- Periodic tick, driven by index.ts ---

  onTick(): void {
    const now = Date.now();
    while (this.spawned && this.teleportCrouchChecks.length && now >= this.teleportCrouchChecks[0]) {
      this.teleportCrouchChecks.shift();
      this.checkCrouch();
    }

    if (now - this.lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
      this.lastHeartbeatAt = now;
      emit({ type: "heartbeat" });
    }

    // World switches/teleports may clear server input while our local value
    // remains true. Re-send start_sneak after the destination has settled.
    if (this.spawned && now >= this.automationReadyAt && this.cfg.crouch_enabled && (!this.sneaking || this.crouchResyncPending || now >= this.nextCrouchCheckAt)) {
      const resync = this.crouchResyncPending || this.serverSneaking === false;
      this.applyCrouch(true, resync);
      if (resync) this.crouchResyncGraceUntil = now + 2000;
      this.crouchResyncPending = false;
      this.nextCrouchCheckAt = now + 2000;
    }

    if (this.spawned) this.sender.tickInput();
    if (this.spawned && now >= this.automationReadyAt && !this.cleaner.paying && this.quietCommands.length) {
      const text = this.quietCommands.shift()!;
      this.sender.command(text);
      emit({ type: "behavior_log", message: `Command dispatched: ${text}` });
    }

    if (this.spawned && this.manualQueue.length && !this.cleaner.paying) {
      // A running sale is finished first, then the command goes out and
      // AutoSell continues right after it.
      if (!this.saleSettled && this.cleaner.keptMenu !== null) {
        if (!this.cleanerBusy) {
          this.cleanerBusy = true;
          void this.cleaner.settleSale().then(done => { this.saleSettled = done; }, () => { this.saleSettled = true; })
            .finally(() => { this.cleanerBusy = false; });
        }
        return;
      }
      this.saleSettled = false;
      this.cancelCleaner();
      this.runForeground(this.manualQueue.shift()!, now);
      return;
    }
    if (this.inventory.readingMultipliers) {
      this.inventory.tickMultipliers(now);
      return;
    }
    if (!this.spawned || now < this.automationReadyAt || (now < this.manualAutosellPauseUntil && !this.cleaner.paying)) return;

    // The shared scheduler keeps /sell open and runs the spawner emptier in
    // between (it closes the menu and reopens it afterwards).
    const sells = !!this.cfg.autosell_enabled && !this.sellRestartPaused(now);
    if (sells !== this.cleanerSells) { this.cleanerSells = sells; void this.cleaner.configure(this.cleanerConfig()); }
    this.inventory.keptMenu = this.cleaner.keptMenu;
    if (this.cleanerBusy) return;
    const task = this.cleaner.paying ? undefined : this.queue.shift();
    if (task) this.runForeground(task, now);
    if (!this.cleaner.needsTick()) return;
    this.cleanerBusy = true;
    void this.cleaner.tick().catch(error => {
      this.cancelCleaner();
      emit({ type: "warning", message: `AutoSell/Spawner: ${error instanceof Error ? error.message : String(error)}` });
    }).finally(() => { this.cleanerBusy = false; this.inventory.keptMenu = this.cleaner.keptMenu; });
  }

  private runForeground(task: ForegroundTask, now: number): void {
    switch (task.kind) {
      case "sell_multipliers":
        this.inventory.interrupt(true);
        this.inventory.requestMultipliers(now);
        this.sender.command("/sellmulti");
        this.postponeAutomation(now + CHAT_COMMAND_GUARD_MS);
        break;
      case "command":
        this.manualAutosellPauseUntil = now + (this.cfg.autosell_enabled ? COMMAND_RESUME_MS : COMMAND_PAUSE_MS);
        this.inventory.interrupt(true, task.text.trim() === "/sell");
        this.sender.send(task.text);
        if (/^\/(?:tpaccept|tpyes)(?:\s|$)/i.test(task.text.trim())) this.scheduleTeleportCrouchCheck(now);
        this.postponeAutomation(
          now + (isTeleportCommand(task.text) ? TELEPORT_COMMAND_GUARD_MS : CHAT_COMMAND_GUARD_MS),
        );
        emit({ type: "behavior_log", message: `Command dispatched: ${task.text}` });
        break;
      case "clean_spawner":
        // An open /sell menu is sold and closed by the scheduler itself.
        if (this.cleaner.keptMenu === null) this.inventory.interrupt(true);
        this.cleaner.enqueue("clean_spawner");
        break;
    }
  }

  // --- Inbound inventory lifecycle messages ---

  onChat(sender: string | null, message: string): void {
    this.cleaner.onChat(sender, message);
    const now = Date.now();

    const plain = message.replace(/§./g, "").replace(/^(?:<HugoSMP>|\[HugoSMP\])\s*/, "").trim();
    if ((!sender || sender.toLowerCase() === "hugosmp") && (
      /^Du wurdest zu deinem Home .+ teleportiert!$/.test(plain) ||
      /^[^:]+ hat deine Teleportations-Anfrage angenommen!$/.test(plain) ||
      /^Du hast die Teleportations-Anfrage von .+ angenommen!$/.test(plain)
    )) {
      this.crouchResyncPending = true;
      this.serverSneaking = null;
      this.scheduleTeleportCrouchCheck(now);
    }
    if (isInventoryBusyMessage(message)) {
      this.inventory.interrupt();
      this.postponeAutomation(now + INVENTORY_BUSY_DELAY_MS);
      return;
    }

  }

  private sellRestartPaused(now: number): boolean { return now >= this.restartPauseStart && now < this.restartPauseEnd; }

  private postponeAutomation(until: number): void {
    this.automationReadyAt = Math.max(this.automationReadyAt, until);
  }

  onSneakStatus(sneaking: boolean): void {
    this.serverSneaking = sneaking;
    // Bound retries of negative feedback without ever releasing held sneak.
    if (!sneaking && this.cfg.crouch_enabled && Date.now() >= this.crouchResyncGraceUntil) {
      this.crouchResyncPending = true;
      this.nextCrouchCheckAt = Date.now();
    }
  }

  checkCrouch(): void {
    if (!this.cfg.crouch_enabled) return;
    this.crouchResyncPending = true;
    this.nextCrouchCheckAt = Date.now();
  }

  private scheduleTeleportCrouchCheck(now: number): void {
    const deadline = now + 3000;
    // Coalesce the same tick's command/chat/position notifications, while
    // retaining checks for successive teleports rather than postponing them.
    if (deadline - (this.teleportCrouchChecks.at(-1) ?? -Infinity) < 50) return;
    this.teleportCrouchChecks.push(deadline);
    if (this.teleportCrouchChecks.length > 64) this.teleportCrouchChecks.shift();
  }

  private applyCrouch(on: boolean, resync = false): void {
    this.sneaking = on;
    this.sender.setSneak(on, resync);
  }
}
