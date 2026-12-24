import { describe, expect, it, vi } from "vitest";
import { AutomationBehaviors, KEEP_SELL_BUTTON_SLOT, type BehaviorConfig, type GameGateway, type GameInventory, type GameSlot } from "../../src/minecraft/behaviors.js";

const item = (slot: number, itemId: string, count = 64, displayName = itemId.replace(/^minecraft:/, "")): GameSlot =>
  ({ slot, itemId, count, displayName, tooltipLines: [] });

/** A small /sell server: 4-row menu, row 4 holds panes and the sell button
 * (dispenser) in slot 35. Shift clicks move a stack into the first free slot
 * unless the item is not sellable; the button empties rows 1-3. */
function server(config: BehaviorConfig, options: { title?: string; opens?: Record<string, boolean>; buttonDead?: boolean } = {}) {
  let now = 100_000, windows = 0;
  let menu: { id: string; slots: Map<number, GameSlot> } | null = null;
  let player = new Map<number, GameSlot>();
  const unsellable = new Set<string>();
  const sold: string[] = [];
  /** Everything sent, in order: commands, "sell-button" and "close". */
  const order: string[] = [];
  const freshMenu = () => {
    const slots = new Map<number, GameSlot>();
    for (let s = 27; s < 35; s++) slots.set(s, item(s, "minecraft:gray_stained_glass_pane", 1, " "));
    slots.set(KEEP_SELL_BUTTON_SLOT, item(KEEP_SELL_BUTTON_SLOT, "minecraft:dispenser", 1, "Verkaufen"));
    return { id: `sell-${++windows}`, slots };
  };
  const snapshot = (): GameInventory => {
    const size = menu ? 36 : 0;
    const slots = [...(menu?.slots.values() ?? []), ...[...player.values()].map(slot => ({ ...slot, slot: slot.slot + size }))];
    return { menuId: menu?.id ?? "player", title: menu ? options.title ?? "§aItems verkaufen" : "Inventory",
      containerSlots: Array.from({ length: size }, (_, i) => i), playerSlots: Array.from({ length: 36 }, (_, i) => size + i), slots: structuredClone(slots) };
  };
  const emit = vi.fn();
  const game: GameGateway = {
    held: vi.fn(async () => {}), sneak: vi.fn(async () => {}),
    chat: vi.fn(async (text: string) => {
      order.push(text);
      if (text === "/sell") menu = freshMenu();
      else if (options.opens?.[text]) menu = { id: `other-${++windows}`, slots: new Map() };
    }),
    inventory: vi.fn(async () => snapshot()),
    click: vi.fn(async (id: string, slot: number, action: "transfer" | "drop" | "left") => {
      if (!menu || menu.id !== id) throw new Error("Menü ersetzt");
      if (action === "left" && slot === KEEP_SELL_BUTTON_SLOT) {
        order.push("sell-button");
        if (options.buttonDead) return;
        for (let s = 0; s < 27; s++) { const stack = menu.slots.get(s); if (stack) { sold.push(stack.itemId); menu.slots.delete(s); } }
        return;
      }
      if (action !== "transfer") return;
      const source = player.get(slot - 36);
      if (!source || unsellable.has(source.itemId)) return;
      const free = Array.from({ length: 27 }, (_, i) => i).find(s => !menu!.slots.has(s));
      if (free === undefined) return;
      player.delete(slot - 36);
      menu.slots.set(free, { ...source, slot: free });
    }),
    close: vi.fn(async (id: string) => { order.push("close"); if (menu?.id === id) menu = null; }),
    openSpawner: vi.fn(async (): Promise<string | null> => null),
  };
  const engine = new AutomationBehaviors(config, game, emit, () => now);
  const tick = async (ms = 50) => { now += ms; await engine.tick(); };
  return {
    engine, game, emit, tick, sold, order, unsellable,
    give: (slot: number, itemId = "minecraft:bone", count = 64) => { player.set(slot, item(slot, itemId, count)); },
    player: () => player,
    menu: () => menu,
    serverClose: () => { menu = null; },
    openOther: () => { menu = { id: `other-${++windows}`, slots: new Map() }; },
    sellCommands: () => vi.mocked(game.chat).mock.calls.filter(([text]) => text === "/sell").length,
    buttonClicks: () => vi.mocked(game.click).mock.calls.filter(([, slot, action]) => slot === KEEP_SELL_BUTTON_SLOT && action === "left").length,
    reset: (next: Map<number, GameSlot>) => { player = next; },
  };
}

const SELL = { autosell_enabled: true, autosell_interval_seconds: 5 } as const;

describe("AutoSell (menu stays open)", () => {
  it("opens /sell once, shifts new items in every tick and presses the sell button only every interval", async () => {
    const s = server(SELL);
    await s.engine.spawned();
    s.give(0); s.give(1, "minecraft:arrow");
    await s.tick(2000); await s.tick();
    expect(s.sellCommands()).toBe(1);
    expect(s.menu()?.id).toBe("sell-1");
    await s.tick(); // layout read, both stacks shifted in the same tick
    expect(s.player().size).toBe(0);
    expect(s.emit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Verkaufen-Button in Reihe 4, Slot 9: Verkaufen (dispenser)") }));
    // A pickup is shifted on the next tick, long before the interval.
    s.give(7, "minecraft:bone", 3); await s.tick();
    expect(s.player().size).toBe(0);
    for (let i = 0; i < 95; i++) await s.tick();
    expect(s.buttonClicks()).toBe(0);
    for (let i = 0; i < 10; i++) await s.tick();
    expect(s.buttonClicks()).toBe(1);
    expect(s.sold.sort()).toEqual(["minecraft:arrow", "minecraft:bone", "minecraft:bone"]);
    // Nothing in the menu: no pointless click at the next interval.
    for (let i = 0; i < 110; i++) await s.tick();
    expect(s.buttonClicks()).toBe(1);
    expect(s.sellCommands()).toBe(1);
    expect(s.game.close).not.toHaveBeenCalled();
  });

  it("sells right away when the menu is full instead of waiting for the interval", async () => {
    const s = server({ ...SELL, autosell_interval_seconds: 600 });
    await s.engine.spawned();
    for (let i = 0; i < 30; i++) s.give(i);
    await s.tick(2000); await s.tick(); await s.tick();
    expect(s.player().size).toBe(3); // 27 free slots
    await s.tick();
    expect(s.buttonClicks()).toBe(1);
    await s.tick();
    expect(s.player().size).toBe(0);
  });

  it("keeps shifting an item the menu sends back, once per server answer, and sells everything else", async () => {
    const s = server(SELL);
    s.unsellable.add("minecraft:diamond_pickaxe");
    await s.engine.spawned();
    s.give(0, "minecraft:diamond_pickaxe", 1); s.give(1);
    await s.tick(2000); await s.tick();
    for (let i = 0; i < 80; i++) await s.tick();
    const pickaxeClicks = () => vi.mocked(s.game.click).mock.calls.filter(([, slot, action]) => slot === 36 && action === "transfer").length;
    // Every 400 ms (once the server answered), never every tick, never skipped.
    expect(pickaxeClicks()).toBeGreaterThanOrEqual(9);
    expect(pickaxeClicks()).toBeLessThanOrEqual(11);
    expect(s.player().has(1)).toBe(false);
    expect(s.emit).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("übersprungen") }));
  });

  it("reopens /sell after the server or a teleport closed the menu", async () => {
    const s = server(SELL);
    await s.engine.spawned();
    await s.tick(2000); await s.tick(); await s.tick();
    s.serverClose();
    await s.tick();
    await s.tick(1400); expect(s.sellCommands()).toBe(1);
    await s.tick(100); expect(s.sellCommands()).toBe(2);
    expect(s.menu()).not.toBeNull();
    // A teleport resets automation; the still-open sell menu is opened fresh.
    s.engine.transition();
    await s.tick(2000); expect(s.game.close).toHaveBeenCalledTimes(1);
    await s.tick(500); expect(s.sellCommands()).toBe(3);
    await s.tick();
    // Every close is followed by exactly one /sell after the delay.
    for (let i = 0; i < 20; i++) { s.serverClose(); await s.tick(); await s.tick(1500); await s.tick(); }
    expect(s.sellCommands()).toBe(23);
  });

  it("closes the kept menu when AutoSell is switched off", async () => {
    const s = server(SELL);
    await s.engine.spawned();
    await s.tick(2000); await s.tick();
    expect(s.engine.keptMenu).toBe("sell-1");
    await s.engine.configure({ ...SELL, autosell_enabled: false });
    expect(s.menu()).toBeNull(); expect(s.engine.keptMenu).toBeNull();
    await s.engine.configure({ ...SELL });
    await s.tick(); expect(s.sellCommands()).toBe(2);
    await s.tick(); expect(s.engine.keptMenu).toBe("sell-2");
    await s.engine.configure({ ...SELL, autosell_enabled: false });
    expect(s.menu()).toBeNull();
    for (let i = 0; i < 100; i++) await s.tick();
    expect(s.sellCommands()).toBe(2);
  });

  it("keeps the answer to its own /sell even when the title is not readable (Bedrock resource-pack glyphs)", async () => {
    const s = server(SELL, { title: "" });
    await s.engine.spawned(); s.give(0);
    await s.tick(2000); await s.tick(); await s.tick();
    expect(s.engine.keptMenu).toBe("sell-1");
    expect(s.player().size).toBe(0);
  });

  it("lets the spawner emptier close the menu for its run and reopens /sell afterwards", async () => {
    const s = server({ ...SELL, spawner_enabled: true, spawner_type: "skeleton", spawner_mode: "interval", spawner_interval_minutes: 15 });
    await s.engine.spawned();
    await s.tick(2000); await s.tick();
    expect(s.sellCommands()).toBe(1);
    await s.tick(3000); // spawner interval due: menu closed, no spawner in reach
    expect(s.game.openSpawner).toHaveBeenCalledTimes(1);
    expect(s.game.close).toHaveBeenCalledWith("sell-1");
    await s.tick(); expect(s.sellCommands()).toBe(2);
  });

  it("finishes the running sale before a command, sends it and goes on selling right away", async () => {
    const s = server({ ...SELL, autosell_interval_seconds: 600 });
    await s.engine.spawned(); s.give(0); s.give(1, "minecraft:arrow");
    await s.tick(2000); await s.tick(); await s.tick();
    expect(s.sold).toEqual([]); // shifted in, the interval is far away
    s.engine.enqueue("chat", "/home farm");
    await s.tick(); await s.tick();
    expect(s.order).toEqual(["/sell", "sell-button", "close", "/home farm"]);
    expect(s.sold.sort()).toEqual(["minecraft:arrow", "minecraft:bone"]);
    // Selling continues half a second later, not after a long pause.
    s.give(4);
    for (let i = 0; i < 9; i++) await s.tick();
    expect(s.sellCommands()).toBe(1);
    await s.tick(); expect(s.sellCommands()).toBe(2);
    await s.tick(); await s.tick();
    expect(s.player().size).toBe(0);
  });

  it("sends a command at once when nothing is being sold, and never waits longer than a second for the server", async () => {
    const idle = server(SELL);
    await idle.engine.spawned(); await idle.tick(2000); await idle.tick();
    idle.engine.enqueue("chat", "/homes"); await idle.tick();
    expect(idle.order).toEqual(["/sell", "close", "/homes"]);

    const dead = server({ ...SELL, autosell_interval_seconds: 600 }, { buttonDead: true });
    await dead.engine.spawned(); dead.give(0); await dead.tick(2000); await dead.tick(); await dead.tick();
    dead.engine.enqueue("chat", "/homes");
    for (let i = 0; i < 20; i++) await dead.tick();
    expect(dead.order).toEqual(["/sell", "sell-button"]);
    await dead.tick();
    expect(dead.order).toEqual(["/sell", "sell-button", "close", "/homes"]);
  });

  it("closes a menu that a command opened without shifting anything into it, then sells again", async () => {
    const s = server(SELL, { opens: { "/ec": true } });
    await s.engine.spawned(); await s.tick(2000); await s.tick();
    s.engine.enqueue("chat", "/ec"); s.give(0); s.give(1);
    await s.tick(); await s.tick();
    vi.mocked(s.game.click).mockClear();
    for (let i = 0; i < 12; i++) await s.tick();
    expect(s.game.click).not.toHaveBeenCalled(); // nothing went into the ender chest
    for (let i = 0; i < 12; i++) await s.tick();
    expect(s.menu()?.id).toBe("sell-3");
    expect(s.player().size).toBe(0);
  });

  it("never shifts into an answer without the sell button and retries later", async () => {
    const s = server(SELL);
    vi.mocked(s.game.chat).mockImplementationOnce(async () => { s.openOther(); });
    await s.engine.spawned(); s.give(0);
    await s.tick(2000);
    for (let i = 0; i < 25; i++) await s.tick();
    expect(s.game.click).not.toHaveBeenCalled(); expect(s.menu()).toBeNull();
    expect(s.emit).toHaveBeenCalledWith({ type: "warning", message: expect.stringContaining("kein Verkaufen-Button") });
    await s.tick(5000); await s.tick(); await s.tick();
    expect(s.player().size).toBe(0);
  });

  it("keeps the command order and the separate manual command budget", async () => {
    const s = server(SELL);
    await s.engine.spawned(); s.give(0); await s.tick(2000); await s.tick(); await s.tick();
    for (const text of ["/home base", "/first", "/second", "/third"]) s.engine.enqueue("chat", text);
    for (let i = 0; i < 6; i++) await s.tick();
    const manual = () => s.order.filter(entry => entry.startsWith("/") && entry !== "/sell");
    expect(manual()).toEqual(["/home base", "/first", "/second"]);
    await s.tick(1500);
    expect(manual()).toEqual(["/home base", "/first", "/second", "/third"]);
  });

  it("retries when /sell stays unanswered and drops a sale when a teleport interrupts it", async () => {
    const s = server(SELL);
    vi.mocked(s.game.chat).mockImplementationOnce(async () => {});
    await s.engine.spawned(); await s.tick(2000);
    await s.tick(10_000); await s.tick(5000);
    expect(s.sellCommands()).toBe(2);
    s.serverClose(); await s.tick(); await s.tick(1500); // /sell is out …
    s.engine.transition(); // … and a teleport comes in between
    await s.tick(100); expect(s.engine.keptMenu).toBeNull();
  });
});
