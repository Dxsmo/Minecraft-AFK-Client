import { describe, expect, it, vi } from "vitest";
import { AutomationBehaviors, type BehaviorConfig, type GameGateway, type GameInventory, type GameSlot } from "../../src/minecraft/behaviors.js";

const slot = (slot: number, itemId = "minecraft:stone", count = 64): GameSlot => ({ slot, itemId, count, displayName: "Stone", tooltipLines: [] });
function fixture(config: BehaviorConfig = {}) {
  let now = 100_000;
  let inventory: GameInventory = { menuId: "player", title: "Inventory", containerSlots: [], playerSlots: [9, 10], slots: [] };
  const emit = vi.fn();
  const game: GameGateway = { held: vi.fn(async () => {}), sneak: vi.fn(async () => {}), chat: vi.fn(async () => {}),
    inventory: vi.fn(async () => structuredClone(inventory)), click: vi.fn(async () => {}), close: vi.fn(async () => {}), openSpawner: vi.fn(async (): Promise<string | null> => "1,2,3") };
  const engine = new AutomationBehaviors(config, game, emit, () => now);
  return { engine, game, emit, advance: (ms: number) => { now += ms; }, inventory: (next: Partial<GameInventory>) => { inventory = { ...inventory, ...next }; },
    sellMenu: (id = "sell-1") => { inventory = { menuId: id, title: "§aItems verkaufen", containerSlots: [0, 1], playerSlots: [2, 3], slots: [slot(2)] }; } };
}

describe("Minecraft automation", () => {
  it("closes an attempted batch on the one-second deadline even if a virtual menu keeps the same counts", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 1 });
    f.game.transferAll = vi.fn(async () => {});
    let cycle = 0;
    vi.mocked(f.game.chat).mockImplementation(async () => { f.sellMenu(`sale-${++cycle}`); });
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [] }); });
    await f.engine.spawned(); f.advance(2000);
    await f.engine.tick(); await f.engine.tick();
    for (let i = 1; i <= 10; i++) {
      f.advance(999); await f.engine.tick();
      expect(f.game.chat).toHaveBeenCalledTimes(i);
      expect(f.game.close).toHaveBeenCalledTimes(i - 1);
      f.advance(1); await f.engine.tick();
      expect(f.game.close).toHaveBeenCalledTimes(i);
      expect(f.game.chat).toHaveBeenCalledTimes(i + 1);
      await f.engine.tick();
    }
    expect(f.game.transferAll).toHaveBeenCalledTimes(11);
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("sends all 36 stacks in one native action and keeps the requested interval despite immediate refills", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 2 });
    f.game.transferAll = vi.fn(async () => {});
    await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu();
    f.inventory({ playerSlots: Array.from({ length: 36 }, (_, i) => i + 27), slots: Array.from({ length: 36 }, (_, i) => slot(i + 27)) });
    await f.engine.tick();
    expect(f.game.transferAll).toHaveBeenCalledExactlyOnceWith("sell-1"); expect(f.game.click).not.toHaveBeenCalled();
    f.engine.onChat(null, "[HugoSMP] +$121,60 (Basis: $64, Bonus: +$57,60 durch 1.9x)");
    await f.engine.tick(); expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1");
    f.inventory({ menuId: "player", containerSlots: [] });
    f.advance(1999); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledTimes(1);
    f.advance(1); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledTimes(2);
  });
  it("keeps the confirmation deadline for a native batch with no inventory change or genuine payout", async () => {
    const f = fixture({ autosell_enabled: true }); f.game.transferAll = vi.fn(async () => {});
    await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    f.advance(4999); await f.engine.tick(); expect(f.game.close).not.toHaveBeenCalled();
    f.advance(1); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Item-Transfer wurde nicht bestätigt") }));
    expect(f.game.transferAll).toHaveBeenCalledTimes(1);
  });
  it("performs the 3-second teleport checks silently, without releasing held input", async () => {
    const f = fixture({ crouch_enabled: true, auto_button: "right" });
    await f.engine.spawned(); await f.engine.tick();
    expect(f.game.sneak).toHaveBeenCalledTimes(1);
    f.advance(5000); f.engine.onChat(null, "Du hast die Teleportations-Anfrage von Steve angenommen!"); await f.engine.tick();
    vi.mocked(f.game.sneak).mockClear(); vi.mocked(f.game.held).mockClear();
    f.advance(2999); await f.engine.tick(); expect(f.game.sneak).not.toHaveBeenCalled();
    f.advance(1); await f.engine.tick(); expect(f.game.sneak).toHaveBeenCalledExactlyOnceWith();
    expect(f.game.held).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
    f.engine.transition(); f.advance(3000); await f.engine.tick();
    expect(f.game.sneak).toHaveBeenCalledTimes(2);
  });

  it("never logs failed sneak checks and retries without changing the button", async () => {
    const f = fixture({ crouch_enabled: true, auto_button: "left" });
    vi.mocked(f.game.sneak).mockRejectedValueOnce(new Error("offline"));
    await f.engine.spawned(); await f.engine.tick(); f.advance(1000); await f.engine.tick();
    expect(f.game.sneak).toHaveBeenCalledTimes(2); expect(f.emit).not.toHaveBeenCalled();
    expect(f.game.held).toHaveBeenCalledExactlyOnceWith({ crouch_enabled: true, auto_button: "left" });
  });

  it("keeps the selected input across reconnects and world transitions, changes it only on configuration", async () => {
    const f = fixture({ auto_button: "right", crouch_enabled: true });
    await f.engine.spawned(); f.engine.joining(); await f.engine.spawned(); f.engine.transition();
    await f.engine.configure({ auto_button: "left", crouch_enabled: true });
    expect(vi.mocked(f.game.held).mock.calls.map(([cfg]) => cfg.auto_button)).toEqual(["right", "right", "left"]);
  });

  it("does not sneak when disabled or accept spoofed teleport announcements", async () => {
    const f = fixture({ crouch_enabled: false }); await f.engine.spawned();
    f.engine.onChat("attacker", "Du wurdest zu deinem Home Test teleportiert!"); f.advance(3000); await f.engine.tick();
    expect(f.game.sneak).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
  });

  it("transfers only player slots from its own current sale menu and waits for acknowledgment", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 60 });
    await f.engine.spawned(); f.advance(2000); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledWith("/sell");
    f.sellMenu(); await f.engine.tick(); expect(f.game.click).toHaveBeenCalledExactlyOnceWith("sell-1", 2, "transfer");
    f.advance(100); await f.engine.tick(); expect(f.game.click).toHaveBeenCalledTimes(1); expect(f.game.close).not.toHaveBeenCalled();
    f.inventory({ slots: [] }); f.advance(100); await f.engine.tick(); expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1");
    const reads = vi.mocked(f.game.inventory).mock.calls.length;
    f.advance(100); await f.engine.tick(); expect(f.game.inventory).toHaveBeenCalledTimes(reads);
  });

  // Sub-second intervals are capped by the server's chat spam limit (see chatBudget.test.ts).
  it.each([1, 2])("keeps a %ss sell interval across repeated cycles without a 1.5s command floor", async interval => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: interval });
    let cycle = 0;
    vi.mocked(f.game.chat).mockImplementation(async () => { f.sellMenu(`sale-${++cycle}`); });
    vi.mocked(f.game.click).mockImplementation(async () => { f.inventory({ slots: [] }); });
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(2000);
    for (let i = 0; i < 12; i++) {
      if (i) { f.advance(interval * 1000 - 1); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledTimes(i); f.advance(1); }
      for (let tick = 0; tick < 4; tick++) await f.engine.tick();
      expect(f.game.chat).toHaveBeenCalledTimes(i + 1);
    }
    expect(f.game.click).toHaveBeenCalledTimes(12); expect(f.emit).not.toHaveBeenCalled();
  });

  it("measures the next sale from dispatch instead of adding the command RPC latency", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 2 });
    vi.mocked(f.game.chat).mockImplementation(async () => { f.advance(500); f.sellMenu(); });
    vi.mocked(f.game.click).mockImplementation(async () => { f.inventory({ slots: [] }); });
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(2000);
    for (let i = 0; i < 4; i++) await f.engine.tick();
    f.advance(1499); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledTimes(1);
    f.advance(1); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledTimes(2);
  });

  it("retries a failed sale without adding a 1.5s cooldown", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 0.25 });
    await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.advance(10000); await f.engine.tick(); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledTimes(2);
  });

  it("waits for content in a newly opened empty sale menu before closing it", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.sellMenu(); f.inventory({ slots: [] }); await f.engine.tick();
    f.advance(400); await f.engine.tick(); expect(f.game.close).not.toHaveBeenCalled();
    f.inventory({ slots: [slot(2)] }); await f.engine.tick();
    expect(f.game.click).toHaveBeenCalledWith("sell-1", 2, "transfer");
  });

  it("accepts a server payout when hoppers refill the transferred slot to the same count", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.sellMenu(); f.inventory({ slots: [slot(2), slot(3)] }); await f.engine.tick();
    f.engine.onChat(null, "[HugoSMP] +$121,60 (Basis: $64, Bonus: +$57,60 durch 1.9x)");
    f.advance(100); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("sell-1", 3, "transfer");
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("ignores player payout imitations and retains a finite deadline for a genuinely stalled transfer", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    f.engine.onChat("attacker", "[HugoSMP] +$121,60 (Basis: $64, Bonus: +$57,60 durch 1.9x)");
    f.engine.onChat(null, "<attacker> [HugoSMP] +$121,60 (Basis: $64, Bonus: +$57,60 durch 1.9x)");
    f.advance(5000); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Item-Transfer wurde nicht bestätigt") }));
    expect(f.game.click).toHaveBeenCalledTimes(1);
  });

  it("does not apply the menu-opening deadline to a sale that is still making progress", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu();
    f.inventory({ playerSlots: [2, 3, 4, 5], slots: [slot(2), slot(3), slot(4), slot(5)] });
    await f.engine.tick();
    for (let i = 2; i <= 5; i++) {
      f.inventory({ slots: Array.from({ length: 5 - i }, (_, n) => slot(i + n + 1)) });
      f.advance(4000); await f.engine.tick();
    }
    expect(f.game.click).toHaveBeenCalledTimes(4);
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1"); expect(f.emit).not.toHaveBeenCalled();
  });

  it("starts the acknowledgment budget after the RPC and preserves payouts received during the click", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu();
    vi.mocked(f.game.click).mockImplementationOnce(async () => {
      f.advance(8000);
      f.engine.onChat("HugoSMP", "+$121,60 (Basis: $64, Bonus: +$57,60 durch 1.9x)");
    });
    await f.engine.tick(); f.advance(100); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1"); expect(f.emit).not.toHaveBeenCalled();
  });

  it("waits for a delayed transfer acknowledgment after a slow click rather than immediately timing out", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu();
    vi.mocked(f.game.click).mockImplementationOnce(async () => { f.advance(8000); });
    await f.engine.tick(); f.advance(100); await f.engine.tick();
    expect(f.game.close).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
    f.inventory({ slots: [] }); f.advance(100); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1");
  });

  it("does not revive an old sale if a teleport happens while its command is being sent", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000);
    vi.mocked(f.game.chat).mockImplementationOnce(async () => { f.engine.transition(); });
    await f.engine.tick(); f.sellMenu(); f.advance(100); await f.engine.tick();
    expect(f.game.click).not.toHaveBeenCalled(); expect(f.game.close).not.toHaveBeenCalled();
  });

  it("waits for delayed menus and does not abandon ownership after half a second", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.advance(1500); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    expect(f.game.click).toHaveBeenCalledExactlyOnceWith("sell-1", 2, "transfer");
  });

  it("recovers missing replies and rejected transfers with finite retry deadlines", async () => {
    const f = fixture({ autosell_enabled: true, autosell_interval_seconds: 60 }); await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.advance(10_000); await f.engine.tick(); f.advance(1500); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledTimes(2);
    f.sellMenu(); vi.mocked(f.game.click).mockRejectedValueOnce(new Error("menu changed")); await f.engine.tick();
    f.inventory({ menuId: "player", containerSlots: [] }); f.advance(1500); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledTimes(3);
  });

  it("abandons stale sale menus after teleport, then resumes using the new menu identity", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    f.engine.transition(); f.inventory({ menuId: "player-new", containerSlots: [], slots: [] }); f.advance(2000); await f.engine.tick();
    f.sellMenu("sell-new"); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("sell-new", 2, "transfer");
  });

  it("resumes after the exact restart pause, including a respawn inside that pause", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned();
    f.engine.pause(0, 120_000); f.advance(60_000); f.engine.joining(); await f.engine.spawned(); await f.engine.tick();
    f.advance(59_999); await f.engine.tick(); expect(f.game.chat).not.toHaveBeenCalled();
    f.advance(1); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledWith("/sell");
  });

  it("leaves foreign/manual menus alone and never clicks a replacement menu", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick();
    f.inventory({ menuId: "foreign", title: "Personal chest", containerSlots: [0, 1], slots: [slot(2)] });
    await f.engine.tick(); f.advance(60_000); await f.engine.tick();
    expect(f.game.click).not.toHaveBeenCalled(); expect(f.game.close).not.toHaveBeenCalled();
  });

  it("preempts automatic selling and keeps the separate manual command budget", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    f.engine.enqueue("chat", "/home base"); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledWith("sell-1"); expect(f.game.chat).toHaveBeenLastCalledWith("/home base");
    f.inventory({ containerSlots: [], menuId: "player" });
    f.engine.enqueue("chat", "/first"); f.engine.enqueue("chat", "/second"); f.engine.enqueue("chat", "/third");
    await f.engine.tick(); await f.engine.tick(); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledWith("/second"); expect(f.game.chat).not.toHaveBeenCalledWith("/third");
    f.advance(1500); await f.engine.tick(); expect(f.game.chat).toHaveBeenLastCalledWith("/third");
  });

  it("closes the active sale menu only once before dispatching a manual command", async () => {
    const f = fixture({ autosell_enabled: true }); await f.engine.spawned(); f.advance(2000); await f.engine.tick(); f.sellMenu(); await f.engine.tick();
    f.engine.enqueue("chat", "/homes"); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("sell-1");
    expect(f.game.chat).toHaveBeenLastCalledWith("/homes");
  });

  it("identifies a failed manual command without silently repeating an ambiguous send", async () => {
    const f = fixture(); await f.engine.spawned();
    vi.mocked(f.game.chat).mockRejectedValueOnce(new Error("deadline_exceeded"));
    f.engine.enqueue("chat", "/home base"); await f.engine.tick(); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Befehl /home base fehlgeschlagen") }));
    expect(f.game.chat).toHaveBeenCalledTimes(1);
  });

  it("reads all nine /desmo categories and closes the matching menu", async () => {
    const f = fixture(); await f.engine.spawned(); f.advance(2000); f.engine.enqueue("read_sell_multipliers"); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledWith("/sellmulti");
    f.inventory({ menuId: "multi", title: "SELL MULTI", containerSlots: Array.from({ length: 9 }, (_, i) => i), slots: Array.from({ length: 9 }, (_, i) => ({ ...slot(i), displayName: `Category ${i}`, tooltipLines: ["Aktueller Multiplikator: 2x", "Fortschritt: 50$/100$ - 50%"] })) });
    await f.engine.tick(); expect(f.game.close).toHaveBeenCalledWith("multi");
    expect(f.emit).toHaveBeenCalledWith({ type: "sell_multipliers", entries: expect.arrayContaining([expect.objectContaining({ multiplier: "2x", progress: "50$/100$ - 50%" })]) });
    expect(f.emit.mock.calls[0][0].entries).toHaveLength(9);
  });

  // Spawner GUI: rows 0-35 storage, bottom row buttons (36 = sell, 44 = drop page).
  const button = (index: number, itemId: string, name: string): GameSlot => ({ slot: index, itemId, count: 1, displayName: name, tooltipLines: [] });
  const spawnerMenu = (stock: GameSlot[], player: GameSlot[] = [], menuId = "spawner"): Partial<GameInventory> => ({ menuId, title: "ꜱᴘᴀᴡɴᴇʀ",
    containerSlots: Array.from({ length: 45 }, (_, i) => i), playerSlots: Array.from({ length: 36 }, (_, i) => 45 + i),
    slots: [...stock, button(36, "minecraft:paper", "Alles verkaufen"), button(44, "minecraft:dropper", "Ganze Seite droppen"), ...player] });
  const skeleton = { spawner_enabled: true, spawner_type: "skeleton", spawner_drop_items: ["minecraft:bone"], spawner_sell_items: ["minecraft:arrow"] };

  it("clicks drop stacks into the inventory, drops them from there, then sells the remaining arrows and closes", async () => {
    const f = fixture({ crouch_enabled: true, ...skeleton });
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    // Held sneak is kept for the first click.
    expect(f.game.openSpawner).toHaveBeenCalledExactlyOnceWith(false, new Set());
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:bone"), slot(2, "minecraft:arrow")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 0, "left");
    f.inventory(spawnerMenu([slot(1, "minecraft:bone"), slot(2, "minecraft:arrow")], [slot(45, "minecraft:bone")])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 45, "drop");
    f.inventory(spawnerMenu([slot(1, "minecraft:bone"), slot(2, "minecraft:arrow")])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 1, "left");
    f.inventory(spawnerMenu([slot(2, "minecraft:arrow")], [slot(46, "minecraft:bone")])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 46, "drop");
    f.inventory(spawnerMenu([slot(2, "minecraft:arrow")])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 36, "left");
    f.inventory(spawnerMenu([])); f.advance(300); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("spawner");
    expect(f.emit).toHaveBeenLastCalledWith({ type: "behavior_log", message: "Spawner aufgeräumt; Menü geschlossen" });
    expect(f.game.click).toHaveBeenCalledTimes(5);
  });

  it("never drops unconfigured player items and uses the page button only when every stack is a drop item", async () => {
    const f = fixture(skeleton);
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:bone")], [slot(45, "minecraft:diamond_sword", 1)])); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 44, "left");
    f.inventory(spawnerMenu([], [slot(45, "minecraft:diamond_sword", 1)])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenCalledTimes(1); expect(f.game.close).toHaveBeenCalledExactlyOnceWith("spawner");
  });

  it("closes a spawner of another type (raw beef in a skeleton setup) and opens the next one in reach", async () => {
    const f = fixture(skeleton);
    vi.mocked(f.game.openSpawner).mockResolvedValueOnce("1,2,3").mockResolvedValueOnce("4,5,6");
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:beef"), slot(1, "minecraft:bone")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).not.toHaveBeenCalled();
    expect(f.game.close).toHaveBeenCalledWith("spawner");
    expect(f.emit).toHaveBeenCalledWith({ type: "behavior_log", message: "Spawner bei 1,2,3 ist ein Cow-Spawner, kein Skeleton-Spawner (enthält beef); suche einen anderen" });
    // The next spawner is searched with the wrong one skipped, and gets cleaned.
    expect(f.game.openSpawner).toHaveBeenLastCalledWith(false, new Set(["1,2,3"]));
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:arrow")], [], "spawner-2")); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner-2", 0, "left");
  });

  it("reports when no spawner of the chosen type is in reach and tries again at the next interval", async () => {
    const f = fixture({ ...skeleton, spawner_mode: "interval", spawner_interval_minutes: 15 });
    vi.mocked(f.game.openSpawner).mockResolvedValueOnce("1,2,3").mockResolvedValue(null);
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:gunpowder")])); f.advance(400); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith({ type: "warning", message: "Spawner: kein Skeleton-Spawner in Reichweite (1 anderer Spawner geprüft); nächster Versuch beim nächsten Intervall" });
    const calls = vi.mocked(f.game.openSpawner).mock.calls.length;
    f.advance(14 * 60_000); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenCalledTimes(calls);
    f.advance(60_000); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenCalledTimes(calls + 1);
    // The wrong spawner stays skipped: the next interval goes straight to the others.
    expect(f.game.openSpawner).toHaveBeenLastCalledWith(false, new Set(["1,2,3"]));
  });

  it("goes through every spawner in reach within one interval run until it finds the right one, then empties it", async () => {
    const f = fixture({ ...skeleton, spawner_mode: "interval", spawner_interval_minutes: 15 });
    vi.mocked(f.game.openSpawner).mockResolvedValueOnce("1,0,0").mockResolvedValueOnce("2,0,0").mockResolvedValueOnce("3,0,0");
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:beef")], [], "m1")); f.advance(400); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:gunpowder")], [], "m2")); f.advance(400); await f.engine.tick();
    expect(f.game.openSpawner).toHaveBeenLastCalledWith(false, new Set(["1,0,0", "2,0,0"]));
    f.inventory(spawnerMenu([slot(0, "minecraft:bone")], [], "m3")); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("m3", 44, "left");
    f.inventory(spawnerMenu([], [], "m3")); f.advance(400); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith({ type: "behavior_log", message: "Spawner aufgeräumt; Menü geschlossen" });
    expect(f.game.openSpawner).toHaveBeenCalledTimes(3);
  });

  it("does nothing spawner-related while the emptier is switched off, the button included", async () => {
    const f = fixture({ ...skeleton, spawner_enabled: false, spawner_mode: "interval", spawner_interval_minutes: 1 });
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    f.advance(5 * 60_000); await f.engine.tick();
    f.engine.enqueue("clean_spawner"); await f.engine.tick();
    expect(f.game.openSpawner).not.toHaveBeenCalled();
    expect(f.emit).toHaveBeenCalledWith({ type: "warning", message: "Spawner: Spawner-Entleerer ist in den Einstellungen deaktiviert" });
  });

  it("keeps the right spawner when it also holds extra drops of the same mob (e.g. a bow or leather)", async () => {
    const f = fixture(skeleton);
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:bow", 1), slot(1, "minecraft:bone")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 1, "left");
    expect(f.emit).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("suche einen anderen") }));
  });

  it("never judges a spawner GUI without its button row (decoration is not loot)", async () => {
    const f = fixture(skeleton);
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory({ menuId: "spawner", title: "Spawner", containerSlots: [0, 1, 2], playerSlots: [3], slots: [slot(0, "minecraft:gray_stained_glass_pane", 1)] }); f.advance(400); await f.engine.tick();
    expect(f.emit).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("kein Skeleton-Spawner") }));
  });

  it("sells first once 30 arrow stacks fill the page, even while bones keep coming", async () => {
    const f = fixture(skeleton);
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    const arrows = Array.from({ length: 30 }, (_, i) => slot(i, "minecraft:arrow"));
    f.inventory(spawnerMenu([...arrows, slot(30, "minecraft:bone")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 36, "left");
    f.inventory(spawnerMenu([slot(30, "minecraft:bone")])); f.advance(300); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 44, "left");
  });

  it("does not sell kept items when the page is not only sell items", async () => {
    const f = fixture({ spawner_enabled: true, spawner_type: "skeleton", spawner_sell_items: ["minecraft:arrow"] });
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:arrow")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).not.toHaveBeenCalled(); expect(f.game.close).toHaveBeenCalledExactlyOnceWith("spawner");
  });

  it("empties once per interval (default 15 min), lets /sell run in between and the button still works anytime", async () => {
    const f = fixture({ ...skeleton, spawner_mode: "interval", spawner_interval_minutes: 15, autosell_enabled: true, autosell_interval_seconds: 60 });
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    expect(f.game.openSpawner).toHaveBeenCalledExactlyOnceWith(false, new Set());
    f.inventory(spawnerMenu([slot(0, "minecraft:bone")])); f.advance(400); await f.engine.tick();
    expect(f.game.click).toHaveBeenLastCalledWith("spawner", 44, "left");
    f.inventory(spawnerMenu([])); f.advance(400); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledWith("spawner");
    expect(f.emit).toHaveBeenCalledWith({ type: "behavior_log", message: "Spawner aufgeräumt; Menü geschlossen" });
    // Between intervals /sell runs normally.
    f.advance(61_000); await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledWith("/sell");
    // The button empties right away, independent of the interval.
    f.engine.enqueue("clean_spawner"); f.advance(2000); await f.engine.tick();
    expect(f.game.openSpawner).toHaveBeenCalledTimes(2);
  });

  it("starts the next interval run after the configured minutes (up to 24 h)", async () => {
    const f = fixture({ ...skeleton, spawner_mode: "interval", spawner_interval_minutes: 24 * 60 });
    vi.mocked(f.game.close).mockImplementation(async () => { f.inventory({ menuId: "player", containerSlots: [], slots: [] }); });
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    f.inventory(spawnerMenu([])); f.advance(400); await f.engine.tick();
    expect(f.game.openSpawner).toHaveBeenCalledTimes(1);
    f.advance(23 * 3_600_000); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenCalledTimes(1);
    f.advance(3_600_000); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenCalledTimes(2);
  });

  it("lifts sneak for one click only when the sneaking click did not open the spawner", async () => {
    const f = fixture({ crouch_enabled: true, ...skeleton });
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.advance(1400); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenCalledTimes(1);
    f.advance(200); await f.engine.tick(); expect(f.game.openSpawner).toHaveBeenLastCalledWith(true, undefined, "1,2,3");
    f.inventory(spawnerMenu([])); f.advance(200); await f.engine.tick();
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("spawner");
  });

  it("gives up after five unconfirmed clicks instead of spamming the server", async () => {
    const f = fixture(skeleton);
    await f.engine.spawned(); f.advance(2000); f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:arrow")])); f.advance(400); await f.engine.tick();
    for (let i = 0; i < 40; i++) { f.advance(500); await f.engine.tick(); }
    expect(f.game.click).toHaveBeenCalledTimes(5);
    expect(f.emit).toHaveBeenCalledWith({ type: "warning", message: "Spawner: Server reagiert nicht auf Klicks; Menü geschlossen" });
    expect(f.game.close).toHaveBeenCalledExactlyOnceWith("spawner");
  });

  it("does not bind a foreground action to the menu it just closed", async () => {
    const f = fixture(skeleton); await f.engine.spawned();
    f.advance(2000);
    f.inventory(spawnerMenu([slot(0, "minecraft:bone"), slot(1, "minecraft:arrow")], [], "old"));
    f.engine.enqueue("clean_spawner"); await f.engine.tick(); f.advance(500); await f.engine.tick();
    expect(f.game.click).not.toHaveBeenCalled();
    f.inventory({ menuId: "new" }); f.advance(100); await f.engine.tick(); expect(f.game.click).toHaveBeenCalledExactlyOnceWith("new", 0, "left");
  });

  it("reads /desmo without a matching title (SELLMULTI glyph title) and explains a timeout", async () => {
    const f = fixture(); await f.engine.spawned(); f.advance(2000);
    f.engine.enqueue("read_sell_multipliers"); await f.engine.tick();
    const entry = (index: number): GameSlot => ({ slot: index, itemId: "minecraft:bread", count: 1, displayName: `Kategorie ${index}`,
      tooltipLines: ["", "» ᴀᴋᴛᴜᴇʟʟᴇʀ ᴍᴜʟᴛɪᴘʟɪᴋᴀᴛᴏʀ: 1.5x", "Fortschritt: 10K$/20K$", "50%"] });
    f.inventory({ menuId: "multi", title: "SELLMULTI", containerSlots: Array.from({ length: 9 }, (_, i) => i), slots: Array.from({ length: 9 }, (_, i) => entry(i)) });
    f.advance(100); await f.engine.tick();
    expect(f.emit).toHaveBeenCalledWith({ type: "sell_multipliers", entries: expect.arrayContaining([{ name: "Kategorie 0", multiplier: "1.5x", progress: "10K$/20K$ - 50%" }]) });
    f.inventory({ menuId: "player", containerSlots: [], slots: [] });
    f.engine.enqueue("read_sell_multipliers"); f.advance(2000); await f.engine.tick();
    f.inventory({ menuId: "multi-2", title: "SELLMULTI", containerSlots: [0], slots: [{ ...entry(0), tooltipLines: ["Unbekannt"] }] });
    f.advance(10_000); await f.engine.tick();
    expect(f.emit).toHaveBeenLastCalledWith({ type: "warning", message: expect.stringContaining('Titel "SELLMULTI"; 1 GUI-Slots; Tooltips vollständig 0/9; Slot 1: Name "Kategorie 0", Lore ["Unbekannt"]') });
  });

  it("does not restore a spawner job after a world transition during the interaction RPC", async () => {
    const f = fixture({ spawner_type: "cow", spawner_drop_items: ["minecraft:beef"] }); await f.engine.spawned();
    vi.mocked(f.game.openSpawner).mockImplementationOnce(async () => { f.engine.transition(); return "1,2,3"; });
    f.engine.enqueue("clean_spawner"); await f.engine.tick();
    f.inventory({ menuId: "foreign", containerSlots: [0, 1], slots: [slot(0, "minecraft:beef"), slot(1, "minecraft:beef")] });
    f.advance(2500); await f.engine.tick(); expect(f.game.click).not.toHaveBeenCalled();
  });
});

describe("recovery without command bursts", () => {
  it("dispatches typed commands despite repeated inventory saving rejections and broken telemetry", async () => {
    const f = fixture({ autosell_enabled: true }); f.game.nativeAutosell = true;
    f.game.suspendSell = vi.fn(async () => { throw Error("settings blocked"); });
    f.game.inventory = vi.fn(async () => { throw Error("telemetry missing"); });
    await f.engine.spawned();
    for (let i = 0; i < 365; i++) f.engine.onChat(null, "[HugoSMP] Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird.");
    f.engine.enqueue("chat", "/homes"); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledExactlyOnceWith("/homes");
    expect(f.game.suspendSell).not.toHaveBeenCalled(); expect(f.game.inventory).not.toHaveBeenCalled();
  });
  it("preserves intentional repeated typed commands in order, while bounding the queue", async () => {
    const f = fixture(); f.game.nativeAutosell = true; await f.engine.spawned();
    for (let i = 0; i < 2; i++) f.engine.enqueue("chat", "/homes");
    await f.engine.tick(); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 100; i++) f.engine.enqueue("chat", `/test${i}`);
    for (let i = 0; i < 100; i++) { f.advance(1500); await f.engine.tick(); }
    expect(f.game.chat).toHaveBeenCalledTimes(34);
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "warning", message: expect.stringContaining("Befehlswarteschlange voll") }));
  });
  it("never returns home or replays manual navigation after reconnects", async () => {
    // Old controller fields may still arrive from a stale browser/process.
    const f = fixture({ autosell_enabled: true, auto_return_home: true, recovery_home: "melon", autosell_command: "/home forbidden" } as BehaviorConfig);
    await f.engine.spawned(); f.advance(5000); await f.engine.tick();
    expect(f.game.chat).toHaveBeenCalledExactlyOnceWith("/sell");
    f.engine.enqueue("chat", "/home manual"); await f.engine.tick();
    f.engine.onChat(null, "[HugoSMP] Du wurdest zu deinem Home manual teleportiert!");
    f.engine.joining(); await f.engine.spawned();
    for (let i = 0; i < 10; i++) { f.advance(30_000); await f.engine.tick(); }
    expect(vi.mocked(f.game.chat).mock.calls.map(([text]) => text).filter(text => text !== "/sell")).toEqual(["/home manual"]);
  });
  it("repairs crouch even while inventory saving repeatedly blocks selling", async () => {
    const f = fixture({ crouch_enabled: true, autosell_enabled: true });
    await f.engine.spawned(); await f.engine.tick(); vi.mocked(f.game.sneak).mockClear();
    f.engine.onChat(null, "[HugoSMP] Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird.");
    f.engine.onChat(null, "Du hast die Teleportations-Anfrage von Steve angenommen!");
    await f.engine.tick(); expect(f.game.sneak).toHaveBeenCalledExactlyOnceWith();
    expect(f.game.chat).not.toHaveBeenCalled();
  });
});

it("sleeps between native maintenance deadlines, wakes for manual commands and releases stopped tasks", async () => {
  const f = fixture({ crouch_enabled: true, autosell_enabled: true }); f.game.nativeAutosell = true;
  await f.engine.spawned(); expect(f.engine.needsTick()).toBe(true);
  await f.engine.tick(); expect(f.engine.needsTick()).toBe(false);
  f.advance(3000); expect(f.engine.needsTick()).toBe(true); await f.engine.tick();
  expect(f.engine.needsTick()).toBe(false);
  f.engine.enqueue("chat", "/fixture manual"); expect(f.engine.needsTick()).toBe(true);
  await f.engine.tick(); expect(f.game.chat).toHaveBeenCalledWith("/fixture manual");
  expect(f.engine.needsTick()).toBe(false);
  f.engine.enqueue("chat", "/fixture abandoned"); f.engine.dispose();
  expect(f.engine.needsTick()).toBe(false); await f.engine.tick();
  expect(f.game.chat).toHaveBeenCalledTimes(1);
});
