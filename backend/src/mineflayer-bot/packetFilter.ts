import { createRequire } from "node:module";
import type { Bot } from "mineflayer";

const require = createRequire(import.meta.url);

/**
 * Packets nothing in this bot reads: effects, sounds, sidebars, recipes. At a
 * busy farm they arrive by the hundreds per second; decoding them only to
 * throw them away is most of an account's CPU time.
 */
const UNUSED = new Set([
  "world_particles", "sound_effect", "named_sound_effect", "entity_sound_effect", "stop_sound", "world_event", "block_break_animation",
  "animation", "hurt_animation", "collect", "entity_head_rotation", "entity_equipment", "update_light",
  "advancements", "select_advancement_tab", "declare_recipes", "recipe_book_add", "recipe_book_remove", "recipe_book_settings", "unlock_recipes",
  "statistics", "map", "boss_bar", "playerlist_header",
  "scoreboard_objective", "scoreboard_score", "scoreboard_display_objective", "reset_score",
]);
/** Only the bot's own values matter (knockback, sneaking, speed); other entities' are skipped. */
const OWN_ENTITY = new Set(["entity_velocity", "entity_metadata", "entity_update_attributes", "entity_effect", "remove_entity_effect", "damage_event"]);

function varint(buffer: Buffer, offset: number): { value: number; next: number } | null {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = buffer[offset + i];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, next: offset + i + 1 };
  }
  return null;
}

type PacketTypes = { types: Record<string, unknown> & { packet: [string, Array<{ name: string; type: [string, { mappings: Record<string, string> }] }>] } };

/** Decides from the undecoded bytes whether a play packet can be dropped. */
export function createPacketFilter(version: string, ownEntityId: () => number | undefined): (packet: Buffer) => boolean {
  const types = (require("minecraft-data")(version).protocol.play.toClient as PacketTypes).types;
  const mappings = types.packet[1].find(field => field.name === "name")!.type[1].mappings;
  const unused = new Set<number>(), own = new Set<number>();
  for (const [id, name] of Object.entries(mappings)) {
    if (UNUSED.has(name)) unused.add(Number(id));
    // Only where the packet starts with the entity id as a varint.
    const fields = (types[`packet_${name}`] as [string, Array<{ name: string; type: unknown }>] | undefined)?.[1];
    if (OWN_ENTITY.has(name) && fields?.[0]?.name === "entityId" && fields[0].type === "varint") own.add(Number(id));
  }
  return packet => {
    const id = varint(packet, 0);
    if (!id) return false;
    if (unused.has(id.value)) return true;
    if (!own.has(id.value)) return false;
    const mine = ownEntityId(), entity = varint(packet, id.next);
    return mine !== undefined && entity !== null && entity.value !== mine;
  };
}

/** Drops unused packets before minecraft-protocol decodes them, in every play phase. */
export function installPacketFilter(bot: Bot): void {
  const client = bot._client as unknown as { version: string; setSerializer(state: string): void;
    deserializer: { _transform(chunk: Buffer, encoding: string, done: (error?: Error) => void): void } };
  let filter: ReturnType<typeof createPacketFilter> | undefined;
  const setSerializer = client.setSerializer.bind(client);
  client.setSerializer = state => {
    setSerializer(state);
    if (state !== "play") return;
    filter ??= createPacketFilter(client.version, () => bot.entity?.id);
    const deserializer = client.deserializer, decode = deserializer._transform.bind(deserializer), skip = filter;
    deserializer._transform = (chunk, encoding, done) => { if (skip(chunk)) done(); else decode(chunk, encoding, done); };
  };
}

type Splitter = { buffer: Buffer; recognizeLegacyPing: boolean; push(packet: Buffer): void; _transform(chunk: Buffer, encoding: string, done: (error?: Error) => void): void };

/**
 * minecraft-protocol's splitter throws and catches an exception (with a full
 * stack trace) after every network read, just to notice that no further packet
 * is complete yet. That was half of an idle account's CPU time.
 */
export function installFastSplitter(bot: Bot): void {
  const splitter = (bot._client as unknown as { splitter: Splitter }).splitter;
  const original = splitter._transform.bind(splitter);
  splitter._transform = (chunk, encoding, done) => {
    if (splitter.recognizeLegacyPing) { original(chunk, encoding, done); return; }
    const buffer = splitter.buffer.length ? Buffer.concat([splitter.buffer, chunk]) : chunk;
    let offset = 0;
    while (offset < buffer.length) {
      const length = varint(buffer, offset);
      if (!length) {
        // Five bytes without an end are no length at all; fewer are simply not here yet.
        if (buffer.length - offset >= 5) { done(new Error("Invalid packet length")); return; }
        break;
      }
      if (length.next + length.value > buffer.length) break;
      splitter.push(buffer.subarray(length.next, length.next + length.value));
      offset = length.next + length.value;
    }
    // Copy the rest so that a few bytes never keep a whole network read alive.
    splitter.buffer = Buffer.from(buffer.subarray(offset));
    done();
  };
}

/**
 * prismarine-physics looks its version data up again on every one of the 20
 * physics ticks per second, and minecraft-data compares all known versions
 * each time. The answer never changes within a process.
 */
export function cacheVersionData(): void {
  const loaded = require.cache[require.resolve("minecraft-data")] ?? (require("minecraft-data"), require.cache[require.resolve("minecraft-data")]);
  if (!loaded || "cachedVersions" in loaded.exports) return;
  const lookup = loaded.exports as ((version: string) => unknown) & Record<string, unknown>;
  const cachedVersions = new Map<string, unknown>();
  const cached = (version: string) => {
    if (typeof version !== "string") return lookup(version);
    let data = cachedVersions.get(version);
    if (!data) { data = lookup(version); if (data) cachedVersions.set(version, data); }
    return data;
  };
  loaded.exports = Object.assign(cached, lookup, { cachedVersions });
}

const SWEEP_MS = 60_000;

/**
 * Mineflayer creates an entity for any packet that mentions an unknown id and
 * keeps entities across a respawn. Neither ever gets a destroy packet, so an
 * account at a farm collects thousands of them within days.
 */
export function startEntitySweep(bot: Bot): () => void {
  const remove = (stale: (entity: Bot["entity"]) => boolean) => {
    for (const [id, entity] of Object.entries(bot.entities ?? {})) {
      if (entity === bot.entity || !stale(entity)) continue;
      const player = entity.username ? bot.players?.[entity.username] : undefined;
      if (player) (player as { entity: unknown }).entity = null;
      delete bot.entities[id];
    }
  };
  // The server announces everything in sight again in the new world.
  bot._client.on("respawn", () => remove(() => true));
  const timer = setInterval(() => remove(entity => !entity.name && !entity.type && !entity.username), SWEEP_MS);
  timer.unref();
  return () => clearInterval(timer);
}
