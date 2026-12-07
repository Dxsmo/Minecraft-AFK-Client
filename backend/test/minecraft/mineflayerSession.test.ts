import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import mc, { type Server, type ServerClient } from "minecraft-protocol";
import minecraftData from "minecraft-data";
import itemFactory from "prismarine-item";
import { startMineflayer, type MineflayerSession } from "../../src/mineflayer-bot/session.js";
import { MineflayerGateway } from "../../src/mineflayer-bot/gateway.js";
import { createBotProcess } from "../../src/minecraft/botProcess.js";
import readline from "node:readline";
import { parseSellEarning } from "../../src/minecraft/sellEarnings.js";

const servers: Server[] = [], sessions: MineflayerSession[] = [], directories: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.stop();
  for (const server of servers.splice(0)) server.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture(version = "1.16.5") {
  const data = minecraftData(version);
  const server = mc.createServer({ host: "127.0.0.1", port: 0, version, "online-mode": false, hideErrors: true });
  servers.push(server);
  const peers: ServerClient[] = [];
  server.on("playerJoin", client => {
    peers.push(client);
    client.write("login", { ...data.loginPacket, entityId: client.id });
    client.write("position", { x: 0, y: 64, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0,
      flags: data.version.version >= 766 ? {} : 0, teleportId: 1, dismountVehicle: false });
    // Deliberately omit update_health: proxies may never send it.
  });
  await once(server, "listening");
  const cache = await mkdtemp(path.join(os.tmpdir(), "afk-mineflayer-test-"));
  directories.push(cache);
  const events: Record<string, unknown>[] = [];
  const ended = vi.fn();
  const session = startMineflayer({ host: "127.0.0.1", port: (server.socketServer.address() as AddressInfo).port,
    username: "LocalTest", auth_type: "offline", version, cache_dir: cache }, event => events.push(event), ended);
  sessions.push(session);
  await vi.waitFor(() => expect(events.some(event => event.type === "spawn")).toBe(true), { timeout: 5000 });
  return { server, peers, session, events, ended };
}

describe("Mineflayer local TCP integration", () => {
  it.each(["1.16.5", "26.1"])("forwards complete gradient-prefixed sale payouts on %s", async version => {
    const f = await fixture(version);
    const payout = "+$3.697,50 (Basis: $2.175, Bonus: +$1.522,50 durch 1.7x)";
    const prefix = "[HugoSMP] ";
    let component: any = { text: payout };
    for (const text of [...prefix].reverse()) component = { text, color: "gray", extra: [component] };
    if (version === "1.16.5") {
      f.peers[0].write("chat", { message: JSON.stringify(component), position: 1, sender: "00000000-0000-0000-0000-000000000000" });
    } else {
      const nbt = (node: any): any => ({ type: "compound", value: {
        text: { type: "string", value: node.text },
        ...(node.extra ? { extra: { type: "list", value: { type: "compound", value: node.extra.map((child: any) => nbt(child).value) } } } : {}),
      } });
      f.peers[0].write("system_chat", { content: nbt(component), isActionBar: false });
    }
    await vi.waitFor(() => expect(f.events.filter(event => event.type === "chat")).toHaveLength(1));
    const event = f.events.find(event => event.type === "chat")!;
    expect(event).toMatchObject({ sender: null, message: prefix + payout });
    expect(parseSellEarning(String(event.message))).toBe(3697.5);
  });

  it("sells despite repeated position corrections and still pauses after a real teleport", async () => {
    const f = await fixture("26.1");
    const commands: number[] = [];
    let x = 0, teleportId = 1;
    f.peers[0].on("chat_command", packet => { if (packet.command === "sell") commands.push(Date.now()); });
    const corrections = setInterval(() => f.peers[0].write("position", {
      x, y: 64, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0,
      flags: {}, teleportId: ++teleportId, dismountVehicle: false,
    }), 100);
    try {
      f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 0.25 });
      await vi.waitFor(() => expect(commands).toHaveLength(1), { timeout: 3500 });
      const teleportedAt = Date.now();
      x = 10;
      await vi.waitFor(() => expect(commands).toHaveLength(2), { timeout: 3500 });
      expect(commands[1] - teleportedAt).toBeGreaterThanOrEqual(2000);
      expect(f.events.filter(event => event.type === "warning")).toEqual([]);
    } finally { clearInterval(corrections); }
  });

  it.each([
    { version: "1.16.5", title: JSON.stringify({ text: "§aItems verkaufen" }), label: "legacy JSON" },
    { version: "26.1", title: { type: "string", value: "§aItems verkaufen" }, label: "NBT string" },
    { version: "26.1", title: { type: "compound", value: {
      text: { type: "string", value: "§aItems " },
      extra: { type: "list", value: { type: "compound", value: [{ text: { type: "string", value: "verkaufen" } }] } },
    } }, label: "NBT compound" },
  ])("activates AutoSell live and sells through a $label menu on $version", async ({ version, title }) => {
    const f = await fixture(version);
    const peer = f.peers[0];
    const Item = itemFactory(version);
    const empty = Item.toNotch(null);
    const stock = Item.toNotch(new Item(minecraftData(version).itemsByName.stone.id, 64));
    let stateId = 0;
    const sendItems = (sold = false) => peer.write("window_items", {
      windowId: 1, stateId: ++stateId, carriedItem: empty,
      items: Array.from({ length: 63 }, (_, slot) => slot === 27 && !sold ? stock : empty),
    });
    const commands: string[] = [];
    const clicks: Array<{ slot: number; mode: number }> = [];
    const closes: number[] = [];
    peer.on(version === "1.16.5" ? "chat" : "chat_command", packet => {
      const command = packet.message ?? `/${packet.command}`;
      commands.push(command);
      if (command !== "/sell") return;
      peer.write("open_window", { windowId: 1, inventoryType: 2, windowTitle: title });
      sendItems();
    });
    peer.on("window_click", packet => {
      if (packet.windowId !== 1) return;
      clicks.push(packet);
      if (version === "1.16.5") peer.write("transaction", { windowId: 1, action: packet.action, accepted: true });
      sendItems(true);
    });
    peer.on("close_window", packet => closes.push(packet.windowId));
    f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 0.25 });
    await vi.waitFor(() => expect(closes.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    f.session.command({ type: "configure", autosell_enabled: false });
    await vi.waitFor(() => expect(f.session.bot.currentWindow).toBeNull());
    expect(commands.length).toBeGreaterThanOrEqual(2);
    expect(commands.every(command => command === "/sell")).toBe(true);
    expect(clicks.length).toBeGreaterThanOrEqual(2);
    expect(clicks.every(click => click.slot === 27 && click.mode === 1)).toBe(true);
    expect(f.events.filter(event => event.type === "warning")).toEqual([]);
  });

  it.each(["1.16.5", "26.1"])("sells all 36 stacks together every 250ms without waiting per stack on %s", async version => {
    const f = await fixture(version);
    const peer = f.peers[0];
    const Item = itemFactory(version);
    const empty = Item.toNotch(null);
    const stock = Item.toNotch(new Item(minecraftData(version).itemsByName.stone.id, 64));
    const title = version === "1.16.5" ? JSON.stringify({ text: "Items verkaufen" }) : { type: "string", value: "Items verkaufen" };
    const cycles: Array<{ started: number; clicks: Array<{ slot: number; mode: number; action: number }> }> = [];
    const closed: number[] = [];
    let stateId = 0;
    const sendItems = (sold: boolean) => peer.write("window_items", {
      windowId: 1, stateId: ++stateId, carriedItem: empty,
      items: Array.from({ length: 63 }, (_, slot) => slot >= 27 && !sold ? stock : empty),
    });
    peer.on(version === "1.16.5" ? "chat" : "chat_command", packet => {
      if ((packet.message ?? `/${packet.command}`) !== "/sell") return;
      cycles.push({ started: Date.now(), clicks: [] });
      peer.write("open_window", { windowId: 1, inventoryType: 2, windowTitle: title });
      sendItems(false);
    });
    peer.on("window_click", packet => {
      if (packet.windowId !== 1) {
        if (version === "1.16.5") peer.write("transaction", { windowId: packet.windowId, action: packet.action, accepted: true });
        return;
      }
      const cycle = cycles.at(-1)!;
      cycle.clicks.push(packet);
      // Hold all server responses until the full inventory has been sent.
      // A per-stack scheduler or per-transaction wait cannot finish this sale.
      if (cycle.clicks.length !== 36) return;
      if (version === "1.16.5") {
        for (const click of cycle.clicks) peer.write("transaction", { windowId: 1, action: click.action, accepted: true });
      }
      sendItems(true);
    });
    peer.on("close_window", () => closed.push(Date.now()));
    f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 0.25 });
    await vi.waitFor(() => expect(closed.length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
    f.session.command({ type: "configure", autosell_enabled: false });
    await vi.waitFor(() => expect(f.session.bot.currentWindow).toBeNull());
    for (const cycle of cycles.slice(0, 3)) {
      expect(cycle.clicks.map(click => click.slot)).toEqual(Array.from({ length: 36 }, (_, i) => i + 27));
      expect(cycle.clicks.every(click => click.mode === 1)).toBe(true);
    }
    // Allow scheduling jitter while catching the previous >=1.8s inventory sweep.
    expect(cycles[2].started - cycles[0].started).toBeLessThan(1000);
    expect(f.events.filter(event => event.type === "warning")).toEqual([]);
  });

  it("keeps one-second sales when a virtual GUI leaves counts unchanged and pays only on close", async () => {
    const f = await fixture("26.1");
    const peer = f.peers[0];
    const Item = itemFactory("26.1");
    const empty = Item.toNotch(null);
    const stock = Item.toNotch(new Item(minecraftData("26.1").itemsByName.stone.id, 64));
    const commands: number[] = [], closes: number[] = [];
    let stateId = 0, transfers = 0;
    peer.on("chat_command", packet => {
      if (packet.command !== "sell") return;
      commands.push(Date.now());
      peer.write("open_window", { windowId: 1, inventoryType: 2, windowTitle: { type: "string", value: "Items verkaufen" } });
      // A full virtual chest cannot be predicted as an ordinary shift move.
      peer.write("window_items", { windowId: 1, stateId: ++stateId, carriedItem: empty,
        items: Array.from({ length: 63 }, (_, slot) => slot <= 27 ? stock : empty) });
    });
    peer.on("window_click", packet => { if (packet.windowId === 1 && packet.mode === 1) transfers++; });
    peer.on("close_window", () => {
      closes.push(Date.now());
      peer.write("system_chat", { isActionBar: false,
        content: { type: "string", value: "[HugoSMP] +$64 (Basis: $40, Bonus: +$24 durch 1.6x)" } });
    });
    f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 1 });
    await vi.waitFor(() => expect(closes.length).toBeGreaterThanOrEqual(3), { timeout: 6500 });
    f.session.command({ type: "configure", autosell_enabled: false });
    await vi.waitFor(() => expect(f.session.bot.currentWindow).toBeNull());
    for (let i = 1; i < 3; i++) {
      expect(commands[i] - commands[i - 1]).toBeGreaterThanOrEqual(950);
      expect(commands[i] - commands[i - 1]).toBeLessThan(1200);
    }
    expect(transfers).toBeGreaterThanOrEqual(3);
    expect(f.events.filter(event => event.type === "chat").length).toBeGreaterThanOrEqual(3);
    expect(f.events.filter(event => event.type === "warning")).toEqual([]);
  });

  it("starts an isolated account process and drains it on stop", async () => {
    const f = await fixture("26.1");
    const cache = await mkdtemp(path.join(os.tmpdir(), "afk-child-test-")); directories.push(cache);
    const child = createBotProcess("JAVA");
    const events: Record<string, unknown>[] = [];
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", line => { try { events.push(JSON.parse(line)); } catch { /* External diagnostic. */ } });
    const errors: Error[] = []; child.on("error", error => errors.push(error));
    child.stdin.write(JSON.stringify({ host: "127.0.0.1", port: (f.server.socketServer.address() as AddressInfo).port,
      username: "ChildTest", auth_type: "offline", version: "26.1", cache_dir: cache }) + "\n");
    try {
      await vi.waitFor(() => expect(events.some(event => event.type === "spawn")).toBe(true), { timeout: 7000 });
      expect(errors).toEqual([]);
      const closed = once(child, "close");
      child.stdin.write('{"type":"disconnect"}\n');
      await closed;
      expect(child.exitCode).toBe(0);
      expect(events.filter(event => event.type === "spawn")).toHaveLength(1);
    } finally { child.kill("SIGKILL"); lines.close(); }
  });

  it.each(["1.16.5", "26.1"])("enters %s without a health packet, sends commands and reports one disconnect", async version => {
    const f = await fixture(version);
    expect(f.events.some(event => event.type === "profile" && event.username === "LocalTest")).toBe(true);
    const received = once(f.peers[0], version === "1.16.5" ? "chat" : "chat_command");
    f.session.command({ type: "chat", text: "/home" });
    const packet = (await received)[0];
    expect(packet.message ?? `/${packet.command}`).toBe("/home");
    f.peers[0].end("Local test kick");
    await vi.waitFor(() => expect(f.ended).toHaveBeenCalledTimes(1));
    expect(f.events.filter(event => event.type === "disconnect")).toHaveLength(1);
    f.session.stop();
    expect(f.ended).toHaveBeenCalledTimes(1);
  });

  it("keeps sneak asserted during checks and disposes the connection exactly once", async () => {
    const f = await fixture();
    const gateway = new MineflayerGateway(f.session.bot);
    const actions: unknown[] = [];
    f.peers[0].on("entity_action", packet => actions.push(packet.actionId));
    await gateway.held({ crouch_enabled: true });
    await gateway.sneak(); await gateway.sneak();
    await vi.waitFor(() => expect(actions.length).toBeGreaterThanOrEqual(3));
    expect(actions).toEqual(["start_sneaking", "start_sneaking", "start_sneaking"]);
    f.session.stop(); f.session.stop();
    expect(f.ended).toHaveBeenCalledTimes(1);
  });
});
