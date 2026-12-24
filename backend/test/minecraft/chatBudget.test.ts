import { expect, it, vi } from "vitest";
import { ChatBudget, AUTOMATIC_CHAT_LIMIT, MANUAL_CHAT_LIMIT } from "../../src/minecraft/chatBudget.js";
import { AutomationBehaviors, type GameGateway, type GameInventory } from "../../src/minecraft/behaviors.js";

it("mirrors the vanilla spam counter: +20 per message, -1 per tick", () => {
  let now = 1000;
  const budget = new ChatBudget(() => now);
  for (let i = 0; i < 5; i++) { expect(budget.allows()).toBe(true); budget.record(); }
  expect(budget.allows(AUTOMATIC_CHAT_LIMIT)).toBe(false);
  expect(budget.allows(MANUAL_CHAT_LIMIT)).toBe(true);
  expect(budget.waitMs()).toBe(1000);
  now += 1000; expect(budget.allows()).toBe(true);
});

/** Vanilla kick check over the actual send times. */
function maxSpamCounter(times: number[]): number {
  let level = 0, last = times[0] ?? 0, max = 0;
  for (const at of times) { level = Math.max(0, level - (at - last) / 50) + 20; last = at; max = Math.max(max, level); }
  return max;
}

it("reopening /sell on a server that keeps closing it never reaches the server's spam kick (disconnect.spam)", async () => {
  let now = 100_000;
  let inventory: GameInventory = { menuId: "player", title: "Inventory", containerSlots: [], playerSlots: [2, 3], slots: [] };
  const sent: number[] = [];
  const game: GameGateway = { held: vi.fn(async () => {}), sneak: vi.fn(async () => {}), openSpawner: vi.fn(async () => null),
    chat: vi.fn(async () => { sent.push(now); inventory = { menuId: `sell-${sent.length}`, title: "§aItems verkaufen", containerSlots: [0, 1], playerSlots: [2, 3], slots: [] }; }),
    inventory: vi.fn(async () => structuredClone(inventory)), click: vi.fn(async () => {}),
    close: vi.fn(async () => { inventory = { menuId: "player", title: "Inventory", containerSlots: [], playerSlots: [2, 3], slots: [] }; }) };
  const engine = new AutomationBehaviors({ autosell_enabled: true, autosell_interval_seconds: 0.25 }, game, vi.fn(), () => now);
  await engine.spawned();
  // The server closes every menu at once; a command each time would continue immediately.
  for (let i = 0; i < 1200; i++) { now += 50; if (i % 3 === 0) engine.cancelForeground(); await engine.tick(); }
  expect(sent.length).toBeGreaterThan(40);
  expect(maxSpamCounter(sent)).toBeLessThanOrEqual(AUTOMATIC_CHAT_LIMIT);
});
