import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_PAY_LEAD_MS, AutoPayScheduler, nextMidnight, parseBalance } from "../../src/minecraft/autoPay.js";
import { AutomationBehaviors, KEEP_SELL_BUTTON_SLOT, type GameGateway, type GameInventory, type GameSlot } from "../../src/minecraft/behaviors.js";

describe("Auto Pay time and amount", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("finds 00:00 German time in winter, summer and on both clock changes", () => {
    const next = (iso: string) => new Date(nextMidnight(Date.parse(iso))).toISOString();
    expect(next("2026-12-25T21:21:00Z")).toBe("2026-12-25T23:00:00.000Z");
    expect(next("2026-12-25T23:00:00Z")).toBe("2026-12-26T23:00:00.000Z");
    expect(next("2026-07-01T12:00:00Z")).toBe("2026-07-01T22:00:00.000Z");
    expect(next("2027-03-27T23:30:00Z")).toBe("2027-03-28T22:00:00.000Z"); // 23-hour day
    expect(next("2026-10-24T22:30:00Z")).toBe("2026-10-25T23:00:00.000Z"); // 25-hour day
  });

  it("runs once per day shortly before midnight and skips a day it woke up too late for", () => {
    vi.setSystemTime(Date.parse("2026-12-25T21:21:00Z"));
    const runs: Array<[string, number]> = [];
    const scheduler = new AutoPayScheduler(delay => runs.push([new Date().toISOString(), delay]));
    scheduler.start();
    vi.advanceTimersByTime(2 * 86_400_000);
    expect(runs).toEqual([["2026-12-25T22:59:57.000Z", AUTO_PAY_LEAD_MS], ["2026-12-26T22:59:57.000Z", AUTO_PAY_LEAD_MS]]);
    vi.setSystemTime(Date.parse("2026-12-28T00:30:00Z")); // jumped over midnight
    vi.advanceTimersByTime(3_600_000);
    expect(runs).toHaveLength(2);
    scheduler.stop();
    vi.advanceTimersByTime(3 * 86_400_000);
    expect(runs).toHaveLength(2);
  });

  it("reads the whole balance as plain digits and never guesses", () => {
    expect(parseBalance("[HugoSMP] Dein Kontostand: $5.151.585,76")).toBe("5151585");
    expect(parseBalance("Dein Kontostand: $950")).toBe("950");
    expect(parseBalance("<HugoSMP> Dein Kontostand: $0,99")).toBe("0");
    expect(parseBalance("[HugoSMP] Dein Kontostand: $12.345")).toBe("12345");
    for (const line of ["$5,15M", "$1.23", "-$5", "$1,234,567.89", ""]) expect(parseBalance(`[HugoSMP] Dein Kontostand: ${line}`)).toBe("unreadable");
    expect(parseBalance("Alex: Dein Kontostand: $999")).toBeNull();
    expect(parseBalance("[HugoSMP] +$3.840 (Basis: $1.920)")).toBeNull();
  });
});

const item = (slot: number, itemId: string): GameSlot => ({ slot, itemId, count: 64, displayName: itemId, tooltipLines: [] });

/** A server whose /sell menu, /bal answer and command order can be followed. */
function setup(balance: string | null = "[HugoSMP] Dein Kontostand: $5.151.585,76") {
  let now = 1_000_000, menu: Map<number, GameSlot> | null = null, windows = 0;
  const player = new Map<number, GameSlot>(), order: Array<[string, number]> = [], messages: string[] = [];
  const game: GameGateway = {
    held: async () => {}, sneak: async () => {}, openSpawner: vi.fn(async () => null),
    chat: async text => {
      order.push([text, now]);
      if (text === "/sell") { windows++; menu = new Map([[KEEP_SELL_BUTTON_SLOT, item(KEEP_SELL_BUTTON_SLOT, "minecraft:dispenser")]]); }
      if (text === "/bal" && balance !== null) engine.onChat(null, balance);
    },
    inventory: async (): Promise<GameInventory> => {
      const size = menu ? 36 : 0;
      return { menuId: menu ? `sell-${windows}` : "player", title: "", containerSlots: Array.from({ length: size }, (_, i) => i),
        playerSlots: Array.from({ length: 36 }, (_, i) => size + i), slots: [...(menu?.values() ?? []), ...[...player.values()].map(slot => ({ ...slot, slot: slot.slot + size }))] };
    },
    click: async (_id, slot, action) => {
      if (action === "left") { order.push(["sell-button", now]); for (const key of menu!.keys()) if (key !== KEEP_SELL_BUTTON_SLOT) menu!.delete(key); }
      else { const stack = player.get(slot - 36)!; player.delete(slot - 36); menu!.set(slot - 36, { ...stack, slot: slot - 36 }); }
    },
    close: async () => { order.push(["close", now]); menu = null; },
  };
  const engine: AutomationBehaviors = new AutomationBehaviors({ autosell_enabled: true, autosell_interval_seconds: 600 }, game,
    event => messages.push(String(event.message)), () => now);
  const run = async (ms: number) => { for (const end = now + ms; now < end;) { now += 50; await engine.tick(); } };
  return { engine, order, messages, run, player, now: () => now, names: () => order.map(([text]) => text) };
}

describe("Auto Pay run", () => {
  it("finishes the sale, asks for the balance on time, pays twice and goes on selling", async () => {
    const s = setup();
    await s.engine.spawned(); await s.run(3000);
    s.player.set(0, item(0, "minecraft:bone")); await s.run(1000);
    s.order.length = 0;
    const midnight = s.now() + 3000;
    s.engine.startPayment("Desmo", 3000);
    await s.run(500);
    // A command typed meanwhile waits until the payment is through.
    s.engine.enqueue("chat", "/home farm"); s.engine.enqueueQuiet("/homes");
    expect(s.engine.hasForegroundWork).toBe(true);
    await s.run(10_000);
    const pay = "/pay Desmo 5151585 confirm";
    expect(s.names()).toEqual(["sell-button", "close", "/bal", pay, pay, "/homes", "/home farm", "/sell"]);
    const at = Object.fromEntries(s.order);
    expect(at["/bal"]).toBeGreaterThanOrEqual(midnight); expect(at["/bal"]).toBeLessThanOrEqual(midnight + 50);
    expect(s.engine.paying).toBe(false);
    expect(s.messages).toContain("Auto Pay: /pay an Desmo über 5151585 zweimal gesendet");
  });

  it.each([
    [null, "keine Antwort auf /bal"],
    ["[HugoSMP] Dein Kontostand: $5,15M", "unbekanntes Format"],
    ["[HugoSMP] Dein Kontostand: $0,40", "nichts zu überweisen"],
  ])("pays nothing for the answer %s and resumes", async (answer, message) => {
    const s = setup(answer);
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment("Desmo", 0); await s.run(20_000);
    expect(s.names().filter(text => text.startsWith("/pay"))).toEqual([]);
    expect(s.names().filter(text => text === "/bal")).toHaveLength(1);
    expect(s.messages.some(text => text.includes(message))).toBe(true);
    expect(s.names().at(-1)).toBe("/sell");
  });

  it("ignores a balance written by another player and survives a teleport", async () => {
    const s = setup(null);
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment("Desmo", 0); await s.run(1500);
    s.engine.onChat("Alex", "Dein Kontostand: $9.999");
    s.engine.transition(); await s.run(500);
    expect(s.names().filter(text => text.startsWith("/pay"))).toEqual([]);
    s.engine.onChat("HugoSMP", "Dein Kontostand: $1.200,00"); await s.run(3000);
    expect(s.names().filter(text => text.startsWith("/pay"))).toEqual(["/pay Desmo 1200 confirm", "/pay Desmo 1200 confirm"]);
  });

  it("stops a running spawner emptying and starts it again afterwards", async () => {
    const s = setup();
    const opened = vi.spyOn((s.engine as unknown as { game: GameGateway }).game, "openSpawner").mockResolvedValue("1,2,3");
    await s.engine.configure({ spawner_enabled: true, spawner_type: "skeleton", spawner_mode: "interval", spawner_interval_minutes: 600 });
    await s.engine.spawned(); await s.run(5500);
    expect(opened).toHaveBeenCalledTimes(1);
    s.engine.startPayment("Desmo", 0); await s.run(3900);
    expect(s.names().filter(text => text.startsWith("/pay"))).toHaveLength(2);
    expect(opened).toHaveBeenCalledTimes(2);
  });
});
