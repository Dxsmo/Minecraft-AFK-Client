import { describe, expect, it, vi } from "vitest";
import { AutomationBehaviors, KEEP_SELL_BUTTON_SLOT, type BehaviorConfig, type GameGateway, type GameInventory, type GameSlot } from "../../src/minecraft/behaviors.js";

const item = (slot: number, itemId: string, count = 64, displayName = itemId.replace(/^minecraft:/, "")): GameSlot =>
  ({ slot, itemId, count, displayName, tooltipLines: [] });

/** A small /sell server: 4-row menu, row 4 holds panes and the sell button
 * (dispenser) in slot 35. Shift clicks move a stack into the first free slot
 * unless the item is not sellable; the button empties rows 1-3. */
function server(config: BehaviorConfig, options: { title?: string } = {}) {
  let now = 100_000, windows = 0;
  let menu: { id: string; slots: Map<number, GameSlot> } | null = null;
  let player = new Map<number, GameSlot>();
  const unsellable = new Set<string>();
  const sold: string[] = [];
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
    chat: vi.fn(async (text: string) => { if (text === "/sell") menu = freshMenu(); }),
    inventory: vi.fn(async () => snapshot()),
    click: vi.fn(async (id: string, slot: number, action: "transfer" | "drop" | "left") => {
      if (!menu || menu.id !== id) throw new Error("Menü ersetzt");
      if (action === "left" && slot === KEEP_SELL_BUTTON_SLOT) {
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
    close: vi.fn(async (id: string) => { if (menu?.id === id) menu = null; }),
    openSpawner: vi.fn(async (): Promise<string | null> => null),
  };
  const engine = new AutomationBehaviors(config, game, emit, () => now);
  const tick = async (ms = 50) => { now += ms; await engine.tick(); };
  return {
    engine, game, emit, tick, sold, unsellable,
    give: (slot: number, itemId = "minecraft:bone", count = 64) => { player.set(slot, item(slot, itemId, count)); },
    player: () => player,
    menu: () => menu,
    serverClose: () => { menu = null; },
    sellCommands: () => vi.mocked(game.chat).mock.calls.filter(([text]) => text === "/sell").length,
    buttonClicks: () => vi.mocked(game.click).mock.calls.filter(([, slot, action]) => slot === KEEP_SELL_BUTTON_SLOT && action === "left").length,
    reset: (next: Map<number, GameSlot>) => { player = next; },
  };
}

const NEW = { autosell_enabled: true, autosell_mode: "new", autosell_interval_seconds: 5 } as const;

describe("AutoSell, new mode (menu stays open)", () => {
  it("opens /sell once, shifts new items in every tick and presses the sell button only every interval", async () => {
    const s = server(NEW);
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
    const s = server({ ...NEW, autosell_interval_seconds: 600 });
    await s.engine.spawned();
    for (let i = 0; i < 30; i++) s.give(i);
    await s.tick(2000); await s.tick(); await s.tick();
    expect(s.player().size).toBe(3); // 27 free slots
    await s.tick();
    expect(s.buttonClicks()).toBe(1);
    await s.tick();
    expect(s.player().size).toBe(0);
  });

  it("remembers items the menu does not accept and keeps selling everything else", async () => {
    const s = server(NEW);
    s.unsellable.add("minecraft:diamond_pickaxe");
    await s.engine.spawned();
    s.give(0, "minecraft:diamond_pickaxe", 1); s.give(1);
    await s.tick(2000); await s.tick();
    for (let i = 0; i < 80; i++) await s.tick();
    const pickaxeClicks = () => vi.mocked(s.game.click).mock.calls.filter(([, slot, action]) => slot === 36 && action === "transfer").length;
    expect(pickaxeClicks()).toBe(3);
    expect(s.emit).toHaveBeenCalledWith({ type: "behavior_log", message: "AutoSell (neu): diamond_pickaxe wird vom Verkaufsmenü nicht angenommen; wird 10 Minuten übersprungen" });
    s.give(2, "minecraft:arrow");
    for (let i = 0; i < 200; i++) await s.tick();
    expect(pickaxeClicks()).toBe(3);
    expect(s.player().has(2)).toBe(false);
    // Tried again after ten minutes.
    await s.tick(10 * 60_000);
    await s.tick();
    expect(pickaxeClicks()).toBe(4);
  });

  it("reopens /sell after the server or a teleport closed the menu", async () => {
    const s = server(NEW);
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

  it("closes the kept menu when AutoSell is switched off or back to the old mode", async () => {
    const s = server(NEW);
    await s.engine.spawned();
    await s.tick(2000); await s.tick();
    expect(s.engine.keptMenu).toBe("sell-1");
    await s.engine.configure({ ...NEW, autosell_mode: "old" });
    expect(s.menu()).toBeNull(); expect(s.engine.keptMenu).toBeNull();
    await s.engine.configure({ ...NEW });
    await s.tick(); expect(s.sellCommands()).toBe(2);
    await s.tick(); expect(s.engine.keptMenu).toBe("sell-2");
    await s.engine.configure({ ...NEW, autosell_enabled: false });
    expect(s.menu()).toBeNull();
    for (let i = 0; i < 100; i++) await s.tick();
    expect(s.sellCommands()).toBe(2);
  });

  it("keeps the answer to its own /sell even when the title is not readable (Bedrock resource-pack glyphs)", async () => {
    const s = server(NEW, { title: "" });
    await s.engine.spawned(); s.give(0);
    await s.tick(2000); await s.tick(); await s.tick();
    expect(s.engine.keptMenu).toBe("sell-1");
    expect(s.player().size).toBe(0);
  });

  it("lets the spawner emptier close the menu for its run and reopens /sell afterwards", async () => {
    const s = server({ ...NEW, spawner_enabled: true, spawner_type: "skeleton", spawner_mode: "interval", spawner_interval_minutes: 15 });
    await s.engine.spawned();
    await s.tick(2000); await s.tick();
    expect(s.sellCommands()).toBe(1);
    await s.tick(3000); // spawner interval due: menu closed, no spawner in reach
    expect(s.game.openSpawner).toHaveBeenCalledTimes(1);
    expect(s.game.close).toHaveBeenCalledWith("sell-1");
    await s.tick(); expect(s.sellCommands()).toBe(2);
  });
});
