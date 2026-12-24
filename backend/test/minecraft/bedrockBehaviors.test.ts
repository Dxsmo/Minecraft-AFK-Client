import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BehaviorState } from "../../src/bedrock-bot/behaviors.js";
import type { Config } from "../../src/bedrock-bot/protocol.js";
import type { BotSender } from "../../src/bedrock-bot/send.js";
import { ChatBudget } from "../../src/minecraft/chatBudget.js";

describe("Bedrock crouch after world transitions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function setup(crouch = true) {
    const sender = { setSneak: vi.fn(), tickInput: vi.fn(), clearMouseActions: vi.fn(), packet: vi.fn(() => true), command: vi.fn(), send: vi.fn(), chatBudget: new ChatBudget() };
    const config: Config = {
      host: "localhost", port: 19132, auth_type: "offline", username: "Bot",
      cache_dir: "", crouch_enabled: crouch,
    };
    return { sender, behavior: new BehaviorState(config, sender as unknown as BotSender) };
  }

  it("re-sends held sneak after joining the lobby and returning to the world", () => {
    const { sender, behavior } = setup();
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    expect(sender.setSneak).toHaveBeenCalledExactlyOnceWith(true, true);
    for (let i = 0; i < 2; i++) {
      behavior.markJoining();
      behavior.onTick();
      expect(sender.setSneak).toHaveBeenCalledTimes(i + 1);
      behavior.markSpawned();
      vi.advanceTimersByTime(300);
      behavior.onTick();
      expect(sender.setSneak).toHaveBeenCalledTimes(i + 2);
    }
    vi.advanceTimersByTime(60_000);
    behavior.onTick();
    expect(sender.setSneak).toHaveBeenCalledTimes(4);
    expect(sender.setSneak).not.toHaveBeenCalledWith(false);
  });

  it("restores sneak after a position teleport without another spawn", () => {
    const { sender, behavior } = setup();
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    behavior.markTeleported();
    vi.advanceTimersByTime(150);
    behavior.onTick();
    expect(sender.setSneak.mock.calls).toEqual([[true, true], [true, true]]);
  });

  it("checks three seconds after accepting TPA even when the account itself is not moved", () => {
    const { sender, behavior } = setup();
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    const check = vi.spyOn(behavior, "checkCrouch");
    behavior.enqueueChat("/tpaccept Steve"); behavior.onTick();
    vi.advanceTimersByTime(2999); behavior.onTick();
    expect(check).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); behavior.onTick();
    expect(check).toHaveBeenCalledTimes(1);
    expect(sender.setSneak.mock.calls.every(([on]) => on === true)).toBe(true);
  });

  it("retains separate checks when another teleport happens within three seconds", () => {
    const { behavior } = setup();
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    const check = vi.spyOn(behavior, "checkCrouch");
    behavior.markTeleported();
    vi.advanceTimersByTime(1000); behavior.markTeleported();
    vi.advanceTimersByTime(2000); behavior.onTick();
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000); behavior.onTick();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("leaves crouch disabled when it is switched off", () => {
    const { sender, behavior } = setup(false);
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    behavior.markTeleported();
    vi.advanceTimersByTime(150);
    behavior.onTick();
    expect(sender.setSneak).not.toHaveBeenCalled();
  });

  it("never accepts teleport requests automatically, even with legacy settings", () => {
    const { sender, behavior } = setup();
    behavior.updateConfig({ crouch_enabled: true, tpauto_enabled: true } as any);
    behavior.markSpawned();
    behavior.onChat("Steve", "Steve wants to teleport to you. /tpaccept Steve tpa");
    vi.advanceTimersByTime(300);
    behavior.onTick();
    expect(sender.send).not.toHaveBeenCalled();
  });
});

describe("Bedrock AutoSell (menu stays open)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("opens /sell once, places every stack into the open menu and clicks the sell button in row 4, slot 9", async () => {
    const sender = { setSneak: vi.fn(), tickInput: vi.fn(), clearMouseActions: vi.fn(), packet: vi.fn(() => true), command: vi.fn(), send: vi.fn(),
      chatBudget: new ChatBudget(), authoritativeInventory: true };
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "" }, sender as unknown as BotSender);
    behavior.updateConfig({ autosell_enabled: true, autosell_interval_seconds: 2 });
    const step = async (ms = 50) => { await vi.advanceTimersByTimeAsync(ms); behavior.onTick(); await vi.advanceTimersByTimeAsync(0); };
    const stack = (network_id: number, stack_id: number, count = 64) => ({ network_id, count, stack_id, has_stack_id: 1 });
    const player = Array.from({ length: 36 }, () => ({ network_id: 0 }));
    player[3] = stack(500, 11); player[20] = stack(501, 12, 5);
    behavior.markSpawned();
    behavior.inventory.onContent({ window_id: 0, input: player });
    await step(3000); await step();
    expect(sender.command.mock.calls.filter(([text]) => text === "/sell")).toHaveLength(1);
    // Geyser shows the 4-row menu as a padded double chest.
    const menu = Array.from({ length: 54 }, (_, i) => i >= 27 ? stack(i === 35 ? 77 : 102, 900 + i, 1) : { network_id: 0 });
    behavior.inventory.onOpen({ window_id: 5, window_type: "container" });
    behavior.inventory.onContent({ window_id: 5, input: menu });
    await step(); await step();
    const requests = () => sender.packet.mock.calls.filter(([name]) => name === "item_stack_request").map(([, body]) => (body as any).requests[0].actions[0]);
    expect(requests()).toEqual([
      expect.objectContaining({ type_id: "place", count: 64, source: expect.objectContaining({ slot: 3, stack_id: 11 }), destination: expect.objectContaining({ slot: 0 }) }),
      expect.objectContaining({ type_id: "place", count: 5, source: expect.objectContaining({ slot: 20, stack_id: 12 }), destination: expect.objectContaining({ slot: 1 }) }),
    ]);
    // The kept menu never pauses the auto button.
    expect(behavior.inventory.mouseBlocked).toBe(false);
    const ids = sender.packet.mock.calls.filter(([name]) => name === "item_stack_request").map(([, body]) => (body as any).requests[0].request_id);
    behavior.inventory.onResponse({ responses: ids.map((request_id, i) => ({ request_id, status: "ok", containers: [
      { slot_type: { container_id: "hotbar_and_inventory" }, slots: [{ slot: i ? 20 : 3, count: 0, item_stack_id: 0 }] },
      { slot_type: { container_id: "container" }, slots: [{ slot: i, count: i ? 5 : 64, item_stack_id: 50 + i }] },
    ] })) });
    for (let i = 0; i < 38; i++) await step();
    expect(requests().filter(action => action.type_id === "take")).toHaveLength(0);
    for (let i = 0; i < 4; i++) await step();
    expect(requests().filter(action => action.type_id === "take")).toEqual([expect.objectContaining({ source: expect.objectContaining({ slot: 35, stack_id: 935 }) })]);
    expect(sender.command.mock.calls.filter(([text]) => text === "/sell")).toHaveLength(1);
    expect(sender.packet.mock.calls.some(([name]) => name === "container_close")).toBe(false);
  });

  const stack = (network_id: number, stack_id: number, count = 64) => ({ network_id, count, stack_id, has_stack_id: 1 });
  /** A bot whose /sell answers with a 4-row menu (button in slot 35). */
  function bot(config: Partial<Config> = {}, answers = true) {
    const order: string[] = [];
    let windows = 0;
    const openSell = () => {
      const window_id = 5 + windows++;
      behavior.inventory.onOpen({ window_id, window_type: "container" });
      behavior.inventory.onContent({ window_id, input: Array.from({ length: 54 }, (_, i) => i >= 27 ? stack(i === 35 ? 77 : 102, 900 + i, 1) : { network_id: 0 }) });
    };
    const sender = { setSneak: vi.fn(), tickInput: vi.fn(), clearMouseActions: vi.fn(), chatBudget: new ChatBudget(), authoritativeInventory: true,
      command: vi.fn((text: string) => { order.push(text); if (text === "/sell" && answers) setTimeout(openSell, 20); }),
      send: vi.fn((text: string) => { order.push(text); }),
      packet: vi.fn((name: string, body: any) => {
        if (name === "container_close") order.push("close");
        const request = body.requests?.[0], action = request?.actions[0];
        if (!action) return true;
        const source = { ...action.source }, destination = { ...action.destination }, count = action.count;
        if (action.type_id === "take" && source.slot === 35) order.push("sell-button");
        setTimeout(() => {
          if (action.type_id === "place") behavior.inventory.onResponse({ responses: [{ request_id: request.request_id, status: "ok", containers: [
            { slot_type: { container_id: "hotbar_and_inventory" }, slots: [{ slot: source.slot, count: 0, item_stack_id: 0 }] },
            { slot_type: { container_id: "container" }, slots: [{ slot: destination.slot, count, item_stack_id: 5000 + destination.slot }] }] }] });
          else {
            behavior.inventory.onResponse({ responses: [{ request_id: request.request_id, status: "error" }] });
            for (let slot = 0; slot < 27; slot++) behavior.inventory.onSlot({ window_id: 4 + windows, slot, item: { network_id: 0 } });
          }
        }, 20);
        return true;
      }) };
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", ...config }, sender as unknown as BotSender);
    const fill = (...items: ReturnType<typeof stack>[]) => behavior.inventory.onContent({ window_id: 0, input: Array.from({ length: 36 }, (_, i) => items[i] ?? { network_id: 0 }) });
    const run = async (ms: number) => { for (let at = 0; at < ms; at += 50) { await vi.advanceTimersByTimeAsync(50); behavior.onTick(); await vi.advanceTimersByTimeAsync(0); } };
    const sells = () => order.filter(entry => entry === "/sell").length;
    return { behavior, sender, order, fill, run, sells };
  }

  it("finishes the running sale before a command, sends it and goes on selling right away", async () => {
    const b = bot({ autosell_enabled: true, autosell_interval_seconds: 600 });
    b.fill(stack(500, 11)); b.behavior.markSpawned(); await b.run(2600);
    expect(b.order).toEqual(["/sell"]);
    b.behavior.enqueueChat("/home farm"); await b.run(300);
    expect(b.order).toEqual(["/sell", "sell-button", "close", "/home farm"]);
    await b.run(1200);
    expect(b.order).toEqual(["/sell", "sell-button", "close", "/home farm", "/sell"]);
    b.fill(stack(500, 12)); await b.run(300);
    expect(b.behavior.inventory.snapshot(() => "stone").slots.some(slot => slot.slot >= 54)).toBe(false);
  });

  it("runs the spawner button after the running sale and reopens /sell afterwards", async () => {
    const b = bot({ autosell_enabled: true, autosell_interval_seconds: 600, spawner_enabled: true, spawner_type: "skeleton" });
    vi.spyOn(b.behavior.autoButton, "openNearestSpawner").mockImplementation(async () => { b.order.push("spawner"); return null; });
    b.fill(stack(500, 11)); b.behavior.markSpawned(); await b.run(2600);
    b.behavior.enqueueCleanSpawner(); await b.run(1500);
    expect(b.order).toEqual(["/sell", "sell-button", "close", "spawner", "/sell"]);
  });

  it("gives manual commands priority in FIFO order, also right after joining", async () => {
    const b = bot({ autosell_enabled: true });
    for (const text of ["/tpahere Steve", "/home", "/homes"]) b.behavior.enqueueChat(text);
    b.behavior.onTick(); expect(b.order).toEqual([]);
    b.behavior.markSpawned(); await b.run(150);
    expect(b.order).toEqual(["/tpahere Steve", "/home", "/homes"]);
  });

  it("opens /sell again after teleports and world switches", async () => {
    const b = bot({ autosell_enabled: true });
    b.fill(); b.behavior.markSpawned(); await b.run(2500); expect(b.sells()).toBe(1);
    b.behavior.markTeleported(); await b.run(2600); expect(b.sells()).toBe(2);
    b.behavior.markJoining(); await b.run(60_000); expect(b.sells()).toBe(2);
    b.fill(); b.behavior.markSpawned(); await b.run(2500); expect(b.sells()).toBe(3);
  });

  it("pauses around a world restart, also when the process is recreated inside the pause, while commands still work", async () => {
    const b = bot({ autosell_enabled: true, autosell_pause_after_ms: 0, autosell_resume_after_ms: 60_000 });
    b.fill(); b.behavior.markSpawned(); await b.run(59_000); expect(b.sells()).toBe(0);
    b.behavior.enqueueChat("/home"); await b.run(100); expect(b.order).toEqual(["/home"]);
    await b.run(3000); expect(b.sells()).toBe(1);
    b.behavior.pauseAutosell(20_000, 210_000);
    await b.run(20_200); expect(b.order.at(-1)).toBe("close");
    await b.run(189_000); expect(b.sells()).toBe(1);
    await b.run(2000); expect(b.sells()).toBe(2);
  });
});
