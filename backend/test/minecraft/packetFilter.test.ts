import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cacheVersionData, createPacketFilter, installFastSplitter, startEntitySweep } from "../../src/mineflayer-bot/packetFilter.js";

const require = createRequire(import.meta.url);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const varint = (value: number) => { const out = []; do { out.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0)); value >>>= 7; } while (value); return Buffer.from(out); };
const frame = (body: Buffer) => Buffer.concat([varint(body.length), body]);

function packetId(version: string, name: string): number {
  const mappings = require("minecraft-data")(version).protocol.play.toClient.types.packet[1][0].type[1].mappings as Record<string, string>;
  return Number(Object.entries(mappings).find(([, value]) => value === name)![0]);
}

it.each(["1.21.11", "26.1"])("skips only packets nothing reads and other entities' values in %s", version => {
  const skip = createPacketFilter(version, () => 300);
  const packet = (name: string, entity = 0) => Buffer.concat([varint(packetId(version, name)), varint(entity), Buffer.alloc(8)]);
  expect(skip(packet("world_particles"))).toBe(true);
  for (const name of ["entity_velocity", "entity_metadata", "entity_update_attributes"]) {
    expect(skip(packet(name, 300))).toBe(false);
    expect(skip(packet(name, 301))).toBe(true);
  }
  for (const name of ["window_items", "set_slot", "open_window", "system_chat", "position", "map_chunk", "block_change", "explosion", "keep_alive", "update_health"])
    expect(skip(packet(name, 301)), name).toBe(false);
  // Before the login the own id is unknown, so nothing may be lost.
  expect(createPacketFilter(version, () => undefined)(packet("entity_velocity", 300))).toBe(false);
});

it("splits packets exactly, however the network cuts them", () => {
  const bodies = [Buffer.from([1]), Buffer.alloc(300, 2), Buffer.alloc(0), Buffer.alloc(20_000, 3), Buffer.from([4, 5])];
  const stream = Buffer.concat(bodies.map(frame));
  for (const size of [1, 2, 3, 127, 4096, stream.length]) {
    const packets: Buffer[] = [], original = vi.fn();
    const splitter = { buffer: Buffer.alloc(0), recognizeLegacyPing: false, push: (packet: Buffer) => { packets.push(Buffer.from(packet)); }, _transform: original };
    installFastSplitter({ _client: { splitter } } as never);
    for (let i = 0; i < stream.length; i += size) splitter._transform(stream.subarray(i, i + size), "", (error?: Error) => expect(error).toBeUndefined());
    expect(Buffer.concat(packets.map(frame)).equals(stream)).toBe(true);
    expect(packets).toHaveLength(bodies.length);
    expect(splitter.buffer).toHaveLength(0);
    expect(original).not.toHaveBeenCalled();
  }
});

it("reports a broken packet length instead of waiting forever", () => {
  const splitter = { buffer: Buffer.alloc(0), recognizeLegacyPing: false, push: vi.fn(), _transform: vi.fn() as any };
  installFastSplitter({ _client: { splitter } } as never);
  const done = vi.fn();
  splitter._transform(Buffer.alloc(6, 0xff), "", done);
  expect(done.mock.calls[0][0]).toBeInstanceOf(Error);
});

it("removes nameless ghosts regularly and everything but itself on a world change", () => {
  const self = { id: 1, username: "Bot" }, other = { id: 2, username: "Alex", type: "player" };
  const bot = { _client: new EventEmitter(), entity: self, players: { Alex: { entity: other } },
    entities: { 1: self, 2: other, 3: { id: 3 }, 4: { id: 4, name: "zombie", type: "hostile" } } as Record<string, unknown> };
  const stop = startEntitySweep(bot as never);
  vi.advanceTimersByTime(60_000);
  expect(Object.keys(bot.entities)).toEqual(["1", "2", "4"]);
  bot._client.emit("respawn");
  expect(bot.entities).toEqual({ 1: self });
  expect(bot.players.Alex.entity).toBeNull();
  stop();
  bot.entities[5] = { id: 5 };
  vi.advanceTimersByTime(120_000);
  expect(bot.entities[5]).toBeDefined();
});

it("returns the same version data as minecraft-data, once per version", () => {
  const original = require("minecraft-data"), expected = original("1.21.11");
  cacheVersionData(); cacheVersionData();
  const cached = require("minecraft-data");
  expect(cached("1.21.11").version).toEqual(expected.version);
  expect(cached("1.21.11")).toBe(cached("1.21.11"));
  expect(cached.versions).toBe(original.versions);
  expect(cached("no-such-version")).toBeNull();
});
