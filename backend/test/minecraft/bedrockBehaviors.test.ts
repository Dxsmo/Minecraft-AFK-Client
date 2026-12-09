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

  it("resumes auto-sell on the authoritative teleport without a second spawn event", () => {
    const { sender, behavior } = setup();
    behavior.updateConfig({ crouch_enabled: true, autosell_enabled: true, autosell_interval_seconds: 1 });
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    expect(sender.command).toHaveBeenCalledExactlyOnceWith("/sell");
    for (let i = 0; i < 2; i++) {
      behavior.markJoining();
      vi.advanceTimersByTime(3 * 60_000);
      behavior.onTick();
      expect(sender.command).toHaveBeenCalledTimes(i + 1);
      behavior.markTeleported();
      vi.advanceTimersByTime(150);
      behavior.onTick();
      expect(sender.command).toHaveBeenCalledTimes(i + 2);
    }
  });

  it("keeps selling every five seconds over time without local inventory data", () => {
    const { sender, behavior } = setup();
    behavior.updateConfig({ crouch_enabled: true, autosell_enabled: true, autosell_interval_seconds: 5 });
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    for (let i = 0; i < 120; i++) {
      vi.advanceTimersByTime(4999);
      behavior.onTick();
      expect(sender.command).toHaveBeenCalledTimes(i + 1);
      vi.advanceTimersByTime(1);
      behavior.onTick();
      expect(sender.command).toHaveBeenCalledTimes(i + 2);
    }
  });

  it("pauses ten seconds before restart and resumes three minutes afterwards across world and config changes", () => {
    const { sender, behavior } = setup();
    const cfg = { crouch_enabled: true, autosell_enabled: true, autosell_interval_seconds: 5 };
    behavior.updateConfig(cfg);
    behavior.markSpawned();
    vi.advanceTimersByTime(300);
    behavior.onTick();
    behavior.pauseAutosell(20_000, 210_000);
    vi.advanceTimersByTime(19_999);
    behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    behavior.onTick();
    behavior.markJoining();
    behavior.markSpawned();
    behavior.markTeleported();
    behavior.updateConfig({ ...cfg, autosell_interval_seconds: 1 });
    behavior.enqueueChat("/home");
    behavior.onTick();
    expect(sender.send).toHaveBeenCalledWith("/home");
    vi.advanceTimersByTime(189_999);
    behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(3);
  });

  it("honors a restart pause supplied when a subprocess is recreated", () => {
    const sender = { setSneak: vi.fn(), tickInput: vi.fn(), clearMouseActions: vi.fn(), packet: vi.fn(() => true), command: vi.fn(), send: vi.fn(), chatBudget: new ChatBudget() };
    const behavior = new BehaviorState({
      host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "",
      autosell_enabled: true, autosell_pause_after_ms: 0, autosell_resume_after_ms: 60_000,
    }, sender as unknown as BotSender);
    behavior.markSpawned();
    vi.advanceTimersByTime(59_999);
    behavior.onTick();
    expect(sender.command).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    behavior.onTick();
    expect(sender.command).toHaveBeenCalledExactlyOnceWith("/sell");
  });

  it("gives manual commands priority and bypasses automation guards in FIFO order", () => {
    const { sender, behavior } = setup();
    behavior.updateConfig({ crouch_enabled: true, autosell_enabled: true, autosell_interval_seconds: 0.25 });
    for (const text of ["/tpahere Steve", "/home", "/homes"]) behavior.enqueueChat(text);
    behavior.onTick();
    expect(sender.send).not.toHaveBeenCalled();
    behavior.markSpawned();
    for (let i = 0; i < 3; i++) behavior.onTick();
    expect(sender.send.mock.calls).toEqual([["/tpahere Steve"], ["/home"], ["/homes"]]);
    expect(sender.command).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    behavior.onTick();
    expect(sender.send).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(4200);
    behavior.onTick();
    expect(sender.send).toHaveBeenCalledTimes(3);
    expect(sender.setSneak).toHaveBeenCalledWith(true, true);
  });

  it("keeps auto-sell paused for five seconds after a manual command despite teleport or inventory-loading replies", () => {
    const { sender, behavior } = setup();
    behavior.updateConfig({ crouch_enabled: true, autosell_enabled: true, autosell_interval_seconds: 0.25 });
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(1);
    behavior.enqueueChat("/tpa Steve"); behavior.onTick();
    expect(sender.send).toHaveBeenCalledWith("/tpa Steve");
    behavior.markTeleported();
    behavior.onChat("HugoSMP", "Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird.");
    vi.advanceTimersByTime(4999); behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1); behavior.onTick();
    expect(sender.command).toHaveBeenCalledTimes(2);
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

describe("Bedrock AutoSell, new mode (menu stays open)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("opens /sell once, places every stack into the open menu and clicks the sell button in row 4, slot 9", async () => {
    const sender = { setSneak: vi.fn(), tickInput: vi.fn(), clearMouseActions: vi.fn(), packet: vi.fn(() => true), command: vi.fn(), send: vi.fn(),
      chatBudget: new ChatBudget(), authoritativeInventory: true };
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "" }, sender as unknown as BotSender);
    behavior.updateConfig({ autosell_enabled: true, autosell_mode: "new", autosell_interval_seconds: 2 });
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
});
