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
  it.each(["1.16.5", "26.1"])("reports the death of the account on %s and joins again after the respawn", async version => {
    const f = await fixture(version), peer = f.peers[0];
    peer.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
    const respawned = once(peer, "client_command");
    if (version === "26.1") peer.write("death_combat_event", { playerId: peer.id, message: { type: "string", value: "LocalTest fell out of the world" } });
    peer.write("update_health", { health: 0, food: 20, foodSaturation: 0 });
    await respawned;
    await vi.waitFor(() => expect(f.events.filter(event => event.type === "death").length).toBeGreaterThan(0));
    if (version === "26.1") expect(f.events).toContainEqual({ type: "death", reason: "LocalTest fell out of the world" });
    expect(f.events).toContainEqual({ type: "death" });
  }, 10_000);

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

  /** A /sell plugin: 4 rows, sell button (dispenser) in row 4, slot 9. Shift
   * clicks move a stack into the menu; the button sells everything in it. */
  function sellPlugin(peer: ServerClient, version: string, title: unknown, stacks: number) {
    const Item = itemFactory(version), items = minecraftData(version).itemsByName;
    const empty = Item.toNotch(null), stone = Item.toNotch(new Item(items.stone.id, 64)), button = Item.toNotch(new Item(items.dispenser.id, 1));
    const player = Array.from({ length: 36 }, (_, i) => i < stacks);
    const menu = Array.from({ length: 35 }, () => false);
    const log: string[] = [], shifted: Array<{ slot: number; at: number }> = [];
    let windowId = 0, stateId = 0, sold = 0;
    const sync = () => peer.write("window_items", { windowId, stateId: ++stateId, carriedItem: empty,
      items: [...menu.map(full => full ? stone : empty), button, ...player.map(full => full ? stone : empty)] });
    const giveBack = () => menu.forEach((full, i) => { if (full) { menu[i] = false; player[player.indexOf(false)] = true; } });
    peer.on(version === "1.16.5" ? "chat" : "chat_command", packet => {
      const command = packet.message ?? `/${packet.command}`;
      log.push(command);
      if (command !== "/sell") return;
      windowId++;
      peer.write("open_window", { windowId, inventoryType: 3, windowTitle: title });
      sync();
    });
    peer.on("window_click", packet => {
      if (packet.windowId !== windowId) return;
      if (version === "1.16.5") peer.write("transaction", { windowId, action: packet.action, accepted: true });
      if (packet.mode === 1 && packet.slot >= 36) {
        shifted.push({ slot: packet.slot, at: Date.now() });
        const free = menu.indexOf(false);
        if (player[packet.slot - 36] && free >= 0) { player[packet.slot - 36] = false; menu[free] = true; }
      } else if (packet.mode === 0 && packet.slot === 35) {
        const count = menu.filter(Boolean).length;
        log.push(`sold ${count}`); sold += count; menu.fill(false);
      }
      sync();
    });
    peer.on("close_window", () => { log.push("close"); giveBack(); });
    return { log, shifted, player, menu, sold: () => sold, give: (slot: number) => { player[slot] = true; sync(); } };
  }

  it.each([
    { version: "1.16.5", title: JSON.stringify({ text: "§aItems verkaufen" }), label: "legacy JSON" },
    { version: "26.1", title: { type: "string", value: "§aItems verkaufen" }, label: "NBT string" },
    { version: "26.1", title: { type: "compound", value: {
      text: { type: "string", value: "§aItems " },
      extra: { type: "list", value: { type: "compound", value: [{ text: { type: "string", value: "verkaufen" } }] } },
    } }, label: "NBT compound" },
  ])("activates AutoSell live, keeps a $label menu open on $version and sells a full inventory in one go", async ({ version, title }) => {
    const f = await fixture(version);
    const shop = sellPlugin(f.peers[0], version, title, 36);
    f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 0.25 });
    await vi.waitFor(() => expect(shop.sold()).toBe(36), { timeout: 6000 });
    // 35 free slots: all stacks go out together instead of one per answer.
    const first = shop.shifted.slice(0, 35);
    expect(new Set(first.map(click => click.slot)).size).toBe(35);
    expect(first.at(-1)!.at - first[0].at).toBeLessThan(200);
    // Later pickups are sold through the same menu.
    shop.give(3); await vi.waitFor(() => expect(shop.sold()).toBe(37), { timeout: 3000 });
    expect(shop.log.filter(entry => entry === "/sell")).toHaveLength(1);
    expect(shop.log).not.toContain("close");
    f.session.command({ type: "configure", autosell_enabled: false });
    await vi.waitFor(() => expect(f.session.bot.currentWindow).toBeNull());
    expect(f.events.filter(event => event.type === "warning")).toEqual([]);
  });

  it.each(["1.16.5", "26.1"])("sells what is in the menu, sends the command and continues within a second on %s", async version => {
    const f = await fixture(version);
    const title = version === "1.16.5" ? JSON.stringify({ text: "Items verkaufen" }) : { type: "string", value: "Items verkaufen" };
    const shop = sellPlugin(f.peers[0], version, title, 5);
    f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 600 });
    await vi.waitFor(() => expect(shop.menu.filter(Boolean)).toHaveLength(5), { timeout: 5000 });
    const typed = Date.now();
    f.session.command({ type: "chat", text: "/home farm" });
    await vi.waitFor(() => expect(shop.log.filter(entry => entry === "/sell")).toHaveLength(2), { timeout: 3000 });
    expect(shop.log).toEqual(["/sell", "sold 5", "close", "/home farm", "/sell"]);
    expect(Date.now() - typed).toBeLessThan(1500);
    shop.give(0); await vi.waitFor(() => expect(shop.menu[0]).toBe(true), { timeout: 2000 });
    expect(f.events.filter(event => event.type === "warning")).toEqual([]);
  });

  /** The money side of the server: sales pay out, /bal answers, /pay moves money. After a menu closes the inventory is
   * saved for a moment and every command is refused, as on HugoSMP. */
  function bank(peer: ServerClient, shop: ReturnType<typeof sellPlugin>, version: string, { savingMs = 0 } = {}) {
    let balance = 1_000_000, credited = 0, savingUntil = 0;
    const paid: Record<string, number> = {}, commands: string[] = [];
    const say = (text: string) => version === "1.16.5" ? peer.write("chat", { message: JSON.stringify({ text }), position: 1, sender: "00000000-0000-0000-0000-000000000000" })
      : peer.write("system_chat", { content: { type: "string", value: text }, isActionBar: false });
    const credit = () => { const sold = shop.sold() - credited; if (sold) { credited += sold; balance += sold * 1000; say(`[HugoSMP] +$${(sold * 1000).toLocaleString("de-DE")} (Basis: $1)`); } };
    peer.on("window_click", () => queueMicrotask(credit));
    peer.on("close_window", () => { savingUntil = Date.now() + savingMs; });
    peer.on(version === "1.16.5" ? "chat" : "chat_command", packet => {
      const command: string = packet.message ?? `/${packet.command}`;
      if (command === "/sell") return;
      commands.push(command);
      if (Date.now() < savingUntil) { say("[HugoSMP] Du kannst dies nicht tun, weil dein Inventar gerade gespeichert oder geladen wird."); return; }
      if (command === "/bal") { say(`[HugoSMP] Dein Kontostand: $${balance.toLocaleString("de-DE")}`); return; }
      const match = /^\/pay (\S+) (\d+) confirm$/.exec(command);
      if (match && Number(match[2]) <= balance && Number(match[2])) { balance -= Number(match[2]); paid[match[1]] = (paid[match[1]] ?? 0) + Number(match[2]); }
    });
    return { paid, commands, balance: () => balance };
  }

  it.each([["1.16.5", 0], ["26.1", 0], ["26.1", 3000]] as const)("pays while AutoSell is running on %s (inventory saved for %i ms)", async (version, savingMs) => {
    const f = await fixture(version);
    const title = version === "1.16.5" ? JSON.stringify({ text: "Items verkaufen" }) : { type: "string", value: "Items verkaufen" };
    const shop = sellPlugin(f.peers[0], version, title, 5), money = bank(f.peers[0], shop, version, { savingMs });
    const farm = setInterval(() => { const slot = shop.player.indexOf(false); if (slot >= 0) shop.give(slot); }, 200);
    try {
      f.session.command({ type: "configure", autosell_enabled: true, autosell_interval_seconds: 0.5 });
      await vi.waitFor(() => expect(shop.sold()).toBeGreaterThan(5), { timeout: 6000 });
      f.session.command({ type: "auto_pay", shares: [{ name: "Desmo", percent: 60 }, { name: "Weit", percent: 40 }], delay_ms: 0, label: "Pay" });
      await vi.waitFor(() => expect(f.events.some(event => /all players|nothing|could not|stopped/.test(String(event.message)))).toBe(true), { timeout: 45_000 });
      const messages = f.events.map(event => String(event.message));
      expect(messages).toContain("Pay: AutoSell is paused until the payment is through");
      expect(messages).toContain("Pay: paid to all players; $0 left on this account");
      const total = money.paid.Desmo + money.paid.Weit;
      expect(money.balance()).toBe(0); expect(total).toBe(1_000_000 + shop.sold() * 1000);
      expect(money.paid.Desmo).toBe(total * 0.6);
      // No menu while money is moved, and AutoSell goes on by itself afterwards.
      const run = shop.log.slice(shop.log.indexOf("/bal"), shop.log.lastIndexOf("/bal") + 1);
      expect(run.filter(entry => !/^\/(?:bal|pay)/.test(entry))).toEqual([]);
      const sold = shop.sold();
      await vi.waitFor(() => expect(shop.sold()).toBeGreaterThan(sold), { timeout: 6000 });
    } finally { clearInterval(farm); }
  }, 60_000);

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
