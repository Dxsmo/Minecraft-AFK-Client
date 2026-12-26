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
import { startMineflayer } from "../../src/mineflayer-bot/session.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** Real Java 26.1 session: a respawn without the server's follow-up packets
 * must not leave the bot frozen (no water push, no knockback). */
it("resumes physics and movement after a respawn without follow-up position/health packets", async () => {
  const version = "26.1";
  const data = minecraftData(version);
  const server: Server = mc.createServer({ host: "127.0.0.1", port: 0, version, "online-mode": false, hideErrors: true });
  cleanup.push(() => server.close());
  const moves: number[] = [];
  server.on("playerJoin", client => {
    client.write("login", { ...data.loginPacket, entityId: client.id });
    client.write("position", { x: 0.5, y: 65, z: 0.5, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {}, teleportId: 1 });
    client.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
    client.on("packet", (_packet, meta) => { if (/^position/.test(meta.name)) moves.push(Date.now()); });
  });
  await once(server, "listening");
  const cache = await mkdtemp(path.join(os.tmpdir(), "afk-physics-"));
  cleanup.push(() => rm(cache, { recursive: true, force: true }));
  const events: Record<string, unknown>[] = [];
  const session = startMineflayer({ host: "127.0.0.1", port: (server.socketServer.address() as AddressInfo).port,
    username: "Physics", auth_type: "offline", version, cache_dir: cache }, event => events.push(event), vi.fn());
  cleanup.push(() => session.stop());
  await vi.waitFor(() => expect(events.some(event => event.type === "spawn")).toBe(true), { timeout: 8000 });
  const bot = session.bot as any;
  const Chunk = prismarineChunk(bot.registry) as unknown as new (options: object) => { setBlockStateId(pos: Vec3, id: number): void };
  const chunk = new Chunk({ minY: -64, worldHeight: 384 });
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setBlockStateId(new Vec3(x, 63, z), bot.registry.blocksByName.stone.defaultState);
  await bot.world.setColumn(0, 0, chunk);
  await vi.waitFor(() => expect(bot.entity.onGround).toBe(true), { timeout: 3000 });

  // The world switch: Mineflayer marks the bot dead and stops simulating.
  bot.isAlive = false; bot.emit("respawn");
  await new Promise(resolve => setTimeout(resolve, 1500));
  const frozenAt = moves.length;
  bot.entity.velocity.x = 0.6; // a hit
  await vi.waitFor(() => expect(events.some(event => String(event.message ?? "").startsWith("Physics had stopped"))).toBe(true), { timeout: 9000 });
  await vi.waitFor(() => expect(bot.entity.position.x).toBeGreaterThan(0.6), { timeout: 3000 });
  expect(bot.isAlive).toBe(true);
  await vi.waitFor(() => expect(moves.length).toBeGreaterThan(frozenAt), { timeout: 3000 }); // arrives over the network
}, 30_000);
