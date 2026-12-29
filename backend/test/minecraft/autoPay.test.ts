import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTO_PAY_LEAD_MS, AutoPayScheduler, parseBalance, parsePayShares, parsePayTimes, payTimeAt, splitAmount, type PayShare } from "../../src/minecraft/autoPay.js";
import { AutomationBehaviors, KEEP_SELL_BUTTON_SLOT, type GameGateway, type GameInventory, type GameSlot } from "../../src/minecraft/behaviors.js";

describe("Auto Pay time and amount", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("knows the German time in winter and summer and never counts an hour twice", () => {
    const time = (iso: string) => payTimeAt(Date.parse(iso));
    expect(time("2026-12-25T23:00:00Z")).toBe("00:00");
    expect(time("2026-07-01T22:00:00Z")).toBe("00:00");
    expect(time("2026-12-26T11:45:00Z")).toBe("12:45");
    expect(time("2027-03-28T01:00:00Z")).toBe("03:00"); // 02:00 to 02:59 does not exist
    expect(time("2026-10-25T00:30:00Z")).toBe("02:30");
    expect(time("2026-10-25T01:30:00Z")).toBeNull(); // 02:30 for the second time
    expect(time("2026-10-25T23:00:00Z")).toBe("00:00");
    expect(parsePayTimes("00:00,12:30,24:00,x,")).toEqual(["00:00", "12:30"]);
  });

  it("runs once per time shortly before it and skips a time it woke up too late for", () => {
    vi.setSystemTime(Date.parse("2026-12-25T21:21:30Z"));
    const runs: Array<[string, string, number]> = [];
    const scheduler = new AutoPayScheduler((time, delay) => { if (["00:00", "12:30"].includes(time)) runs.push([time, new Date().toISOString(), delay]); });
    scheduler.start();
    vi.advanceTimersByTime(86_400_000);
    expect(runs).toEqual([["00:00", "2026-12-25T22:59:57.000Z", AUTO_PAY_LEAD_MS], ["12:30", "2026-12-26T11:29:57.000Z", AUTO_PAY_LEAD_MS]]);
    vi.setSystemTime(Date.parse("2026-12-26T23:01:30Z")); // jumped over midnight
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

const balanceLine = (amount: string) => `[HugoSMP] Dein Kontostand: $${amount}`;

/** A server whose /sell menu, /bal answers (the last one repeats) and command order can be followed. */
function setup(...answers: Array<string | null>) {
  if (!answers.length) answers = [balanceLine("5.151.585,76"), balanceLine("0,76")];
  let now = 1_000_000, menu: Map<number, GameSlot> | null = null, windows = 0;
  const player = new Map<number, GameSlot>(), order: Array<[string, number]> = [], messages: string[] = [];
  const game: GameGateway = {
    held: async () => {}, sneak: async () => {}, openSpawner: vi.fn(async () => null),
    chat: async text => {
      order.push([text, now]);
      if (text === "/sell") { windows++; menu = new Map([[KEEP_SELL_BUTTON_SLOT, item(KEEP_SELL_BUTTON_SLOT, "minecraft:dispenser")]]); }
      const answer = text === "/bal" ? answers.length > 1 ? answers.shift() : answers[0] : null;
      if (answer) engine.onChat(null, answer);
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
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 3000);
    await s.run(500);
    // A command typed meanwhile waits until the payment is through.
    s.engine.enqueue("chat", "/home farm"); s.engine.enqueueQuiet("/homes");
    expect(s.engine.hasForegroundWork).toBe(true);
    await s.run(10_000);
    const pay = "/pay Desmo 5151585 confirm";
    expect(s.names()).toEqual(["sell-button", "close", "/bal", pay, pay, "/bal", "/homes", "/home farm", "/sell"]);
    const at = Object.fromEntries([...s.order].reverse());
    expect(at["/bal"]).toBeGreaterThanOrEqual(midnight); expect(at["/bal"]).toBeLessThanOrEqual(midnight + 50);
    expect(s.engine.paying).toBe(false);
    expect(s.messages).toContain("Auto Pay: paid to Desmo; $0 left on this account");
  });

  it.each([
    [null, "no answer to /bal; nothing is paid"],
    ["[HugoSMP] Dein Kontostand: $5,15M", "unknown format; nothing is paid"],
    ["[HugoSMP] Dein Kontostand: $0,40", "nothing to pay"],
  ])("pays nothing for the answer %s and resumes", async (answer, message) => {
    const s = setup(answer);
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(35_000);
    expect(s.names().filter(text => text.startsWith("/pay"))).toEqual([]);
    expect(s.names().filter(text => text === "/bal")).toHaveLength(answer ? 1 : 6);
    expect(s.messages.some(text => text.includes(message))).toBe(true);
    expect(s.names().at(-1)).toBe("/sell");
  });

  it("tries again while more than 10,000 is left and stops as soon as it is gone", async () => {
    const s = setup(balanceLine("5.151.585,76"), balanceLine("5.151.590,00"), balanceLine("10.000,99"));
    await s.engine.spawned(); await s.run(3000); s.order.length = 0;
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(15_000);
    expect(s.names()).toEqual(["close", "/bal", "/pay Desmo 5151585 confirm", "/pay Desmo 5151585 confirm", "/bal",
      "/pay Desmo 5151590 confirm", "/pay Desmo 5151590 confirm", "/bal", "/sell"]);
    expect(s.messages).toContain("Auto Pay: $5151590 is still on this account; trying again (2/3)");
    expect(s.messages).toContain("Auto Pay: paid to Desmo; $10000 left on this account");
  });

  it("gives up after three rounds and goes on with everything else", async () => {
    const s = setup(balanceLine("10.001"));
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(30_000);
    expect(s.names().filter(text => text.startsWith("/pay"))).toHaveLength(6);
    expect(s.names().filter(text => text === "/bal")).toHaveLength(4);
    expect(s.messages).toContain("Auto Pay: gave up after 3 attempts; $10001 is still on this account");
    expect(s.engine.paying).toBe(false); expect(s.names().at(-1)).toBe("/sell");
  });

  it("says so when the result cannot be checked", async () => {
    const s = setup(balanceLine("20.000"), null);
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(45_000);
    expect(s.names().filter(text => text.startsWith("/pay"))).toHaveLength(2);
    expect(s.messages).toContain("Auto Pay: no answer to /bal, so the result could not be checked");
  });

  it("ignores a balance written by another player and survives a teleport", async () => {
    const s = setup(null);
    await s.engine.spawned(); await s.run(3000);
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(1500);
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
    s.engine.startPayment([{ name: "Desmo", percent: 100 }], 0); await s.run(6500);
    expect(s.names().filter(text => text.startsWith("/pay"))).toHaveLength(2);
    expect(opened).toHaveBeenCalledTimes(2);
  });
});

describe("Auto Pay with several receivers", () => {
  const shares: PayShare[] = [{ name: "Desmo", percent: 50 }, { name: "Weit", percent: 30 }, { name: ".BuOG7527", percent: 20 }];

  /** A server with a real balance. `confirmations`: how many identical commands one payment needs. */
  function bank(start: number, options: { confirmations?: number; refuse?: string; income?: number; receipts?: boolean; startAt?: number } = {}) {
    let balance = start, repeated = 0, last = "";
    const paid: Record<string, number> = {};
    const s = setup();
    const game = (s.engine as unknown as { game: GameGateway }).game, chat = game.chat;
    game.chat = async text => {
      if (text === "/bal") { s.order.push([text, s.now()]); s.engine.onChat(null, balanceLine(balance.toLocaleString("de-DE"))); return; }
      await chat(text);
      const match = /^\/pay (\S+) (\d+) confirm$/.exec(text);
      if (!match) return;
      repeated = text === last ? repeated + 1 : 1; last = text;
      const amount = Number(match[2]);
      if (repeated < (options.confirmations ?? 1) || amount > balance || match[1] === options.refuse) return;
      repeated = 0; balance -= amount; paid[match[1]] = (paid[match[1]] ?? 0) + amount;
      if (options.receipts) s.engine.onChat(null, `[HugoSMP] Du hast ${match[1]} $${amount.toLocaleString("de-DE")} gezahlt.`);
      balance += options.income ?? 0;
    };
    return { ...s, paid, balance: () => balance };
  }

  it("splits whole dollars and gives the rest to the last one", () => {
    expect(splitAmount(1001n, shares)).toEqual([500n, 300n, 201n]);
    expect(parsePayShares(JSON.stringify(shares))).toEqual(shares);
    for (const raw of ["", "[]", "{}", "[null]", '[{"name":"Desmo","percent":50}]', '[{"name":"/op x","percent":100}]']) expect(parsePayShares(raw)).toEqual([]);
  });

  it.each([1, 2])("pays everyone exactly once when the server needs %i command(s) per payment", async confirmations => {
    const b = bank(5_151_585, { confirmations });
    await b.engine.spawned(); await b.run(3000); b.order.length = 0;
    b.engine.startPayment(shares, 0); await b.run(60_000);
    expect(b.paid).toEqual({ Desmo: 2_575_792, Weit: 1_545_475, ".BuOG7527": 1_030_318 });
    expect(b.balance()).toBe(0);
    expect(b.messages).toContain("Auto Pay: $2575792 (50 %) paid to Desmo");
    expect(b.messages).toContain("Auto Pay: paid to all players; $0 left on this account");
    expect(b.names().at(-1)).toBe("/sell");
  });

  it("trusts the server's receipt when other money comes in at the same time", async () => {
    const b = bank(1_000_000, { receipts: true, income: 5_000_000 });
    await b.engine.spawned(); await b.run(3000);
    b.engine.startPayment(shares.slice(0, 2).map(share => ({ ...share, percent: 50 })), 0); await b.run(60_000);
    expect(b.names().filter(text => text.startsWith("/pay Desmo"))).toHaveLength(1);
    expect(b.paid.Desmo).toBe(500_000);
  });

  it("keeps the share of a player who cannot be paid", async () => {
    const b = bank(1_000_000, { refuse: "Desmo" });
    await b.engine.spawned(); await b.run(3000);
    b.engine.startPayment(shares, 0); await b.run(90_000);
    expect(b.paid).toEqual({ Weit: 300_000, ".BuOG7527": 200_000 });
    expect(b.balance()).toBe(500_000);
    expect(b.messages).toContain("Auto Pay: $500000 could not be paid to Desmo after 3 attempts");
    expect(b.messages).toContain("Auto Pay: not everything could be paid; $500000 left on this account");
    expect(b.engine.paying).toBe(false);
  });

  it("repeats what the server refuses while it saves the inventory, without paying twice", async () => {
    for (const [receivers, start] of [shares, [{ name: "Desmo", percent: 100 }]].flatMap(list => [1, 2, 3, 4, 5].map(seed => [list, seed] as const))) {
      const b = bank(1_000_000);
      const game = (b.engine as unknown as { game: GameGateway }).game, chat = game.chat;
      let random = start;
      game.chat = async text => {
        // Half of all commands are refused.
        random = random * 48_271 % 2_147_483_647;
        if (text !== "/sell" && random % 2) { b.order.push([`refused ${text}`, b.now()]); b.engine.onChat(null, "[HugoSMP] Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird."); return; }
        await chat(text);
      };
      await b.engine.spawned(); await b.run(3000);
      b.engine.startPayment(receivers, 0); await b.run(300_000);
      expect(Object.values(b.paid).reduce((sum, amount) => sum + amount, 0)).toBe(1_000_000);
      expect(b.paid.Desmo).toBe(receivers.length > 1 ? 500_000 : 1_000_000);
      expect(b.engine.paying).toBe(false);
      expect(b.names().at(-1)).toBe("/sell");
    }
  });

  it("closes a sell menu that opens late, in the middle of the payment", async () => {
    const b = bank(1_000_000), game = (b.engine as unknown as { game: GameGateway }).game, chat = game.chat, inventory = game.inventory;
    let late = false, open = false;
    game.inventory = async () => open ? { menuId: "late", title: "", containerSlots: Array.from({ length: 36 }, (_, i) => i), playerSlots: [], slots: [] } : inventory();
    const close = game.close;
    game.close = async menu => { if (menu === "late") { open = false; b.order.push(["close late", b.now()]); } else await close(menu); };
    game.chat = async text => { expect(open, text).toBe(false); await chat(text); if (text === "/bal" && !late) { late = true; open = true; } };
    await b.engine.spawned(); await b.run(3000);
    b.engine.startPayment(shares, 0); await b.run(60_000);
    expect(b.names().filter(text => text === "close late")).toHaveLength(1);
    expect(b.paid).toEqual({ Desmo: 500_000, Weit: 300_000, ".BuOG7527": 200_000 });
  });

  it("refuses a second payment while one is running", async () => {
    const b = bank(1_000);
    await b.engine.spawned(); await b.run(3000);
    b.engine.startPayment(shares, 0); b.engine.startPayment([{ name: "Weit", percent: 100 }], 0, "Pay"); await b.run(60_000);
    expect(b.messages).toContain("Pay: another payment is still running; nothing is paid");
    expect(b.paid).toEqual({ Desmo: 500, Weit: 300, ".BuOG7527": 200 });
  });
});
