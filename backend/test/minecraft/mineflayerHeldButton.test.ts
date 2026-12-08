import { afterEach, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import mc, { type Server } from "minecraft-protocol";
import minecraftData from "minecraft-data";
import prismarineChunk from "prismarine-chunk";
import { Vec3 } from "vec3";
import { startMineflayer, type MineflayerSession } from "../../src/mineflayer-bot/session.js";
import { MineflayerGateway } from "../../src/mineflayer-bot/gateway.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** Real Java 26.1 TCP session; Mineflayer physics stays idle like behind some proxies. */
it("breaks and places on the looked-at block face while looking straight ahead (pitch 0) on 26.1", async () => {
  const version = "26.1";
  const data = minecraftData(version);
  const server: Server = mc.createServer({ host: "127.0.0.1", port: 0, version, "online-mode": false, hideErrors: true });
  cleanup.push(() => server.close());
  const seen: Array<{ name: string; data: any }> = [];
  server.on("playerJoin", client => {
    client.write("login", { ...data.loginPacket, entityId: client.id });
    client.write("position", { x: 0.5, y: 64, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {}, teleportId: 1, dismountVehicle: false });
    client.on("packet", (packet, meta) => { if (["block_dig", "block_place", "use_item"].includes(meta.name)) seen.push({ name: meta.name, data: packet }); });
  });
  await once(server, "listening");
  const cache = await mkdtemp(path.join(os.tmpdir(), "afk-held-button-"));
  cleanup.push(() => rm(cache, { recursive: true, force: true }));
  const events: Record<string, unknown>[] = [];
  const session: MineflayerSession = startMineflayer({ host: "127.0.0.1", port: (server.socketServer.address() as AddressInfo).port,
    username: "HeldButton", auth_type: "offline", version, cache_dir: cache }, event => events.push(event), vi.fn());
  cleanup.push(() => session.stop());
  await vi.waitFor(() => expect(events.some(event => event.type === "spawn")).toBe(true), { timeout: 8000 });

  // Stone three blocks north (-Z) at eye level; the bot looks exactly north with pitch 0.
  const bot = session.bot;
  const registry = (bot as unknown as { registry: Parameters<typeof prismarineChunk>[0] }).registry;
  const Chunk = prismarineChunk(registry) as unknown as new (options: object) => { setBlockStateId(pos: Vec3, id: number): void };
  const chunk = new Chunk({ minY: -64, worldHeight: 384 });
  chunk.setBlockStateId(new Vec3(0, 65, 13), (registry as any).blocksByName.stone.defaultState);
  await (bot.world as unknown as { setColumn(x: number, z: number, chunk: unknown): Promise<void> }).setColumn(0, -1, chunk);
  await bot.look(0, 0, true);
  expect(bot.entity.pitch).toBe(0);

  const gateway = new MineflayerGateway(bot);
  await gateway.held({ auto_button: "left" });
  const dig = gateway.tickButton(Date.now()).catch(() => undefined);
  await vi.waitFor(() => expect(seen.find(packet => packet.name === "block_dig")?.data).toMatchObject({ status: 0, location: { x: 0, y: 65, z: -3 }, face: 3 }));
  // The bot never turned its head to dig.
  expect(bot.entity.pitch).toBeCloseTo(0, 9); expect(bot.entity.yaw).toBeCloseTo(0, 9);
  gateway.suspendButton(); await dig;
  await vi.waitFor(() => expect(seen.filter(packet => packet.name === "block_dig").map(packet => packet.data.status)).toEqual([0, 1]));

  await gateway.held({ auto_button: "right" });
  await gateway.tickButton(Date.now() + 10_000);
  await vi.waitFor(() => expect(seen.find(packet => packet.name === "block_place")?.data).toMatchObject({ location: { x: 0, y: 65, z: -3 }, direction: 3, cursorZ: 1 }));
  expect(seen.some(packet => packet.name === "use_item")).toBe(false);
}, 20_000);
