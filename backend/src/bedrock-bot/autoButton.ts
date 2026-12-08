import { createRequire } from "node:module";
import type { BotSender, InputFrame, PlayerView } from "./send.js";
import type { BedrockInventory } from "./inventory.js";
import { emit } from "./protocol.js";

const require = createRequire(import.meta.url);
type Vec = { x: number; y: number; z: number };
type Mode = "off" | "left" | "right";
const key = (p: Vec) => `${p.x},${p.y},${p.z}`;
const chunk = (p: Vec): Vec => ({ x: Math.floor(p.x / 16), y: Math.floor(p.y / 16), z: Math.floor(p.z / 16) });
/** 64-bit FNV-1 of a block name: the order of the vanilla runtime palette. */
function fnv1(name: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(name)) { hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn; hash ^= BigInt(byte); }
  return hash;
}

/** Number of states of a server-defined (custom) block: product of its enum properties. */
function customStateCount(state: any): number {
  const simple = (() => { try { return require("prismarine-nbt").simplify(state); } catch { return state; } })();
  const properties: any[] = Array.isArray(simple?.properties) ? simple.properties : [];
  return properties.reduce((count, property) => count * Math.max(1, Array.isArray(property?.enum) ? property.enum.length : 1), 1);
}

/**
 * Non-hashed runtime IDs are positions in the palette sorted by FNV-1 of the
 * block name. Server-defined blocks (start_game.block_properties, e.g. Geyser
 * custom skulls/blocks) are sorted into that palette too and shift every ID
 * after them. Without this the bot reads the wrong blocks (it "mined" air
 * in its own head as polished_blackstone_wall).
 */
export function runtimePalette(blockStates: Array<{ name: string }>, vanilla: Record<string, any>, blockProperties: unknown): Record<number, any> | null {
  const customs = (Array.isArray(blockProperties) ? blockProperties : [])
    .filter((entry: any) => typeof entry?.name === "string" && !entry.name.startsWith("minecraft:"))
    .map((entry: any) => ({ name: entry.name as string, start: -1, count: customStateCount(entry.state) }));
  if (!customs.length) return null;
  const groups: Array<{ name: string; start: number; count: number }> = [];
  for (let i = 0; i < blockStates.length; i++) {
    const name = `minecraft:${blockStates[i].name.replace(/^minecraft:/, "")}`;
    if (groups.at(-1)?.name === name) groups.at(-1)!.count++; else groups.push({ name, start: i, count: 1 });
  }
  const ordered = [...groups, ...customs].map(group => ({ ...group, hash: fnv1(group.name) }))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  const palette: Record<number, any> = {};
  let id = 0;
  for (const group of ordered) {
    for (let k = 0; k < group.count; k++, id++) if (group.start >= 0) palette[id] = vanilla[group.start + k];
  }
  return palette;
}

/** start_game names the dimension ("overworld"), chunk packets number it (0). */
export function dimensionId(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  const name = String(value ?? "").replace(/^minecraft:/, "").toLowerCase();
  return name === "nether" ? 1 : name === "end" || name === "the_end" ? 2 : 0;
}
/** Blocks without collision that the crosshair still targets (not air, fluids or invisible markers). */
const OUTLINE_ONLY = (name: string) => !/^(air|cave_air|void_air|water|flowing_water|lava|flowing_lava|bubble_column|light_block.*|light|structure_void|moving_block)$/.test(name);
const finite = (p: any): p is Vec => p && [p.x, p.y, p.z].every(Number.isFinite);
/** minecraft-data entity categories a left/right click may target. */
const ATTACKABLE = new Set(["hostile", "mob", "animal", "passive", "ambient", "water_creature"]);

/** Decode network subchunks into runtime IDs, without storing biomes or NBT.
 * Unknown/custom IDs remain opaque: they must never become transparent air. */
function readSubchunk(payload: Buffer): { blocks: Uint32Array; consumed: number; y?: number } {
  let offset = 0;
  const byte = () => { if (offset >= payload.length) throw new Error("Truncated subchunk"); return payload[offset++]; };
  const uint = () => {
    let n = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = byte();
      if (shift === 28 && b > 15) throw new Error("Overflowing subchunk varint");
      n = (n | ((b & 127) << shift)) >>> 0;
      if (!(b & 128)) return n;
    }
    throw new Error("Invalid subchunk varint");
  };
  const signed = () => { const n = uint(); return (n >>> 1) ^ -(n & 1); };
  const version = byte();
  if (version !== 8 && version !== 9) throw new Error("Unsupported subchunk");
  const layers = byte();
  const y = version === 9 ? (byte() << 24) >> 24 : undefined;
  if (layers > 2) throw new Error("Invalid storage count");
  // A zero-storage section is explicitly all air (caller supplies that ID).
  let blocks = new Uint32Array();
  for (let layer = 0; layer < layers; layer++) {
    const header = byte(), bits = header >>> 1;
    if (!(header & 1) || ![0, 1, 2, 3, 4, 5, 6, 8, 16].includes(bits)) throw new Error("Unsupported block storage");
    if (!bits) { const runtime = signed() >>> 0; if (!layer) blocks = new Uint32Array(4096).fill(runtime); continue; }
    const perWord = Math.floor(32 / bits), words = Math.ceil(4096 / perWord);
    const start = offset;
    if (start + words * 4 > payload.length) throw new Error("Truncated block storage");
    offset += words * 4;
    const count = signed();
    if (count < 1 || count > 65536) throw new Error("Invalid block palette");
    const palette = Array.from({ length: count }, () => signed() >>> 0);
    const output = new Uint32Array(4096), mask = (1 << bits) - 1;
    for (let i = 0; i < output.length; i++) {
      const word = payload.readUInt32LE(start + Math.floor(i / perWord) * 4);
      const index = (word >>> ((i % perWord) * bits)) & mask;
      if (index >= palette.length) throw new Error("Invalid palette index");
      output[i] = palette[index];
    }
    if (!layer) blocks = output;
  }
  return { blocks, consumed: offset, y };
}

export function decodeMouseSubchunk(payload: Buffer): Uint32Array { return readSubchunk(payload).blocks; }

/** Ray/box intersection, returning distance and the entered Bedrock face. */
function intersect(origin: Vec, direction: Vec, min: Vec, max: Vec): { distance: number; face: number } | null {
  let near = 0, far = 6, face = 0;
  for (const [axis, lowFace, highFace] of [["x", 4, 5], ["y", 0, 1], ["z", 2, 3]] as const) {
    const d = direction[axis];
    if (Math.abs(d) < 1e-8) { if (origin[axis] < min[axis] || origin[axis] > max[axis]) return null; continue; }
    const a = (min[axis] - origin[axis]) / d, b = (max[axis] - origin[axis]) / d;
    const enter = Math.min(a, b), exit = Math.max(a, b);
    if (enter > near) { near = enter; face = d > 0 ? lowFace : highFace; }
    far = Math.min(far, exit);
    if (near > far) return null;
  }
  return far >= 0 ? { distance: near, face } : null;
}

/** Desired mouse input survives teleports; world targets never survive worlds.
 * Stores at most 27 nearby 16 KiB sections and 128 nearby entities per account. */
export class BedrockAutoButton {
  private mode: Mode = "off";
  private registry: any;
  private Block: any;
  private startGameData: any;
  private itemStates: any;
  private sections = new Map<string, Uint32Array>();
  private airUpdates = new Map<string, { position: Vec; block_runtime_id: number }>();
  private pending = new Map<string, number>();
  private entities = new Map<string, { runtime: bigint; unique: string; kind: string; position: Vec; width: number; height: number }>();
  private dimension = 0;
  private air = 0;
  private useUntil = 0;
  private usingItem = false;
  private useRequested = false;
  private lastUseHand: BedrockInventory["mouseHand"] = null;
  private releasePending: object | null = null;
  private mining: { position: Vec; face: number; runtime: number; started: number; duration: number } | null = null;
  private lastAttack = 0;
  private worldLookupUntil = 0;
  private worldGeneration = 0;
  /** Sub-chunks may only be requested after the server announced request mode
   * in a level_chunk (sub_chunk_count -1/-2). Geyser always sends complete
   * chunks; an unsolicited subchunk_request makes it stop processing the
   * session (no command answers, then "RakNet transport closed (reason 22)"). */
  private subchunkRequests = false;
  /** Why the held button did nothing, reported while it stays idle. */
  private idleReason = "";
  private activeAt = 0;
  private reportedAt = 0;
  private chunkStats = { received: 0, stored: 0, lastCount: null as unknown, lastLength: 0, lastError: "", lastHead: "" };
  private hashedIds: unknown = null;
  private customBlocks = 0;
  private customNames = "";
  private activity = { start: 0, cont: 0, predict: 0, use: 0, changes: 0, serverBreak: 0 };
  private activityAt = 0;
  private lastTarget: { label: string; position: Vec } | null = null;

  constructor(private sender: BotSender, private inventory: BedrockInventory, private version: string) {}

  configure(mode: Mode = "off"): void {
    if (mode === this.mode) return;
    const view = this.sender.playerView;
    const hand = this.inventory.mouseHand ?? this.lastUseHand;
    if (this.mode === "right" && this.useRequested && view && hand) this.releasePending = { transaction: {
      legacy: { legacy_request_id: 0 }, transaction_type: "item_release", actions: [],
      transaction_data: { action_type: "release", hotbar_slot: hand.slot, held_item: hand.item, head_pos: view.position, hand: "main_hand" },
    } };
    this.flushRelease();
    if (this.mining) this.sender.queueBlockAction({ action: "abort_break", position: this.mining.position, face: this.mining.face });
    this.mode = mode; this.mining = null; this.useUntil = 0; this.useRequested = false;
    this.activeAt = Date.now(); this.reportedAt = 0; this.activityAt = Date.now();
    this.activity = { start: 0, cont: 0, predict: 0, use: 0, changes: 0, serverBreak: 0 };
    if (mode === "off") this.pending.clear();
    else if (!this.registry && this.startGameData) this.initializeRegistry();
  }

  reset(dimension: unknown = this.dimension): void {
    this.worldGeneration++;
    this.dimension = dimensionId(dimension); this.sections.clear(); this.pending.clear(); this.entities.clear();
    this.airUpdates.clear();
    this.releasePending = null; this.lastUseHand = null; this.sender.clearMouseActions();
    this.mining = null; this.usingItem = false; this.useUntil = 0; this.useRequested = false;
  }

  teleported(): void {
    this.worldGeneration++;
    // The server cancels interactions on a teleport. Reapply desired input
    // against the destination without emitting a mouse-release packet.
    this.mining = null; this.usingItem = false; this.useUntil = 0; this.useRequested = false;
    this.releasePending = null; this.sender.clearMouseActions();
  }

  private flushRelease(): boolean {
    if (this.releasePending && !this.sender.packet("inventory_transaction", this.releasePending)) return false;
    this.releasePending = null;
    return true;
  }

  onStartGame(packet: any): void {
    this.reset(packet.dimension ?? 0);
    this.subchunkRequests = false;
    this.startGameData = { itemstates: packet.itemstates, block_network_ids_are_hashes: packet.block_network_ids_are_hashes, block_properties: packet.block_properties };
    this.hashedIds = packet.block_network_ids_are_hashes;
    this.registry = undefined; this.Block = undefined;
    if (this.mode !== "off") this.initializeRegistry();
  }

  onItemRegistry(packet: any): void {
    if (Array.isArray(packet.itemstates)) this.itemStates = packet.itemstates;
    if (this.registry) this.initializeRegistry();
  }

  private initializeRegistry(): void {
    this.registry = require("prismarine-registry")(`bedrock_${this.version}`);
    this.registry.handleStartGame({ ...this.startGameData, itemstates: this.startGameData?.itemstates ?? this.itemStates ?? this.registry.writeItemStates() });
    this.Block = require("prismarine-block")(this.registry);
    if (!this.startGameData?.block_network_ids_are_hashes) {
      const palette = runtimePalette(this.registry.blockStates ?? [], this.registry.blocksByRuntimeId, this.startGameData?.block_properties);
      if (palette) {
        this.registry.blocksByRuntimeId = palette;
        this.customBlocks = (this.startGameData.block_properties as unknown[]).length;
        this.customNames = (this.startGameData.block_properties as Array<{ name?: string; state?: unknown }>)
          .filter(entry => typeof entry?.name === "string" && !entry.name.startsWith("minecraft:"))
          .map(entry => `${entry.name}×${customStateCount(entry.state)}`).join(", ");
      }
    }
    const air = (Object.entries(this.registry.blocksByRuntimeId) as [string, any][])
      .find(([, block]) => block.stateId === this.registry.blocksByName.air.defaultState);
    this.air = air ? Number(air[0]) >>> 0 : 0;
    for (const update of this.airUpdates.values()) this.onUpdateBlock(update);
    this.airUpdates.clear();
  }

  private nearby(p: Vec): boolean {
    const view = this.sender.playerView;
    if (!view) return false;
    const center = chunk(view.position);
    return Math.abs(p.x - center.x) <= 1 && Math.abs(p.y - center.y) <= 1 && Math.abs(p.z - center.z) <= 1;
  }

  onSubchunk(packet: any): void {
    if ((this.mode === "off" && Date.now() > this.worldLookupUntil) || !this.registry || packet.cache_enabled || dimensionId(packet.dimension) !== this.dimension || !finite(packet.origin)) return;
    for (const entry of (packet.entries ?? []).slice(0, 256)) {
      const p = { x: packet.origin.x + entry.dx, y: packet.origin.y + entry.dy, z: packet.origin.z + entry.dz };
      if (!this.nearby(p) || !this.pending.has(key(p))) continue;
      try {
        const values = entry.result === "success_all_air" ? new Uint32Array(4096).fill(this.air)
          : entry.result === "success" && Buffer.isBuffer(entry.payload) && entry.payload.length <= 256_000 ? decodeMouseSubchunk(entry.payload) : null;
        if (!values) continue;
        this.sections.set(key(p), values);
        this.pending.delete(key(p));
      } catch { /* Unknown chunk encoding stays unavailable and is requested again. */ }
    }
  }

  /** Geyser sends complete level chunks instead of on-demand subchunks. Keep
   * only the sections around the player, also before the user enables input. */
  onLevelChunk(packet: any): void {
    if (!Number.isInteger(packet.x) || !Number.isInteger(packet.z)) return;
    if (packet.dimension != null && dimensionId(packet.dimension) !== this.dimension) return;
    const count = packet.sub_chunk_count;
    this.chunkStats.received++; this.chunkStats.lastCount = count;
    this.chunkStats.lastLength = Buffer.isBuffer(packet.payload) ? packet.payload.length : -1;
    if (Buffer.isBuffer(packet.payload)) this.chunkStats.lastHead = packet.payload.subarray(0, 8).toString("hex");
    // -1/-2 (also read as unsigned 0xFFFFFFFF/0xFFFFFFFE): the client must request sections.
    if (count === -1 || count === -2 || count === 0xffffffff || count === 0xfffffffe) { this.subchunkRequests = true; return; }
    if (packet.cache_enabled || !Buffer.isBuffer(packet.payload)) return;
    if (!Number.isInteger(count) || count < 0 || count > 64) return;
    const view = this.sender.playerView;
    if (!view || Math.abs(packet.x - chunk(view.position).x) > 1 || Math.abs(packet.z - chunk(view.position).z) > 1) return;
    let offset = 0;
    try {
      const decoded: Array<[string, Uint32Array]> = [];
      const bottom = this.dimension === 0 ? -4 : 0, top = this.dimension === 0 ? 19 : 15;
      let highest = bottom - 1;
      for (let i = 0; i < count; i++) {
        const section = readSubchunk(packet.payload.subarray(offset)); offset += section.consumed;
        const p = { x: packet.x, y: section.y ?? i + bottom, z: packet.z };
        highest = Math.max(highest, p.y);
        if (this.nearby(p)) decoded.push([key(p), section.blocks]);
      }
      // A complete chunk omits the empty sections above its last one: air.
      for (let y = highest + 1; y <= top; y++) {
        const p = { x: packet.x, y, z: packet.z };
        if (this.nearby(p)) decoded.push([key(p), new Uint32Array()]);
      }
      this.chunkStats.stored++;
      for (const [id, data] of decoded) {
        this.sections.set(id, data); this.pending.delete(id);
        for (const [blockId, update] of this.airUpdates) if (key(chunk(update.position)) === id) this.airUpdates.delete(blockId);
      }
      for (const [id] of this.sections) { const [x, y, z] = id.split(",").map(Number); if (!this.nearby({ x, y, z })) this.sections.delete(id); }
    } catch (err) {
      // Leave existing authoritative sections unchanged on malformed data.
      this.chunkStats.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Geyser answers an accepted start_break with a block_start_break level event. */
  onLevelEvent(packet: any): void {
    if (!/^block_(start|stop)_break$/.test(String(packet?.event))) return;
    this.activity.serverBreak++;
    // Geyser's start event carries the real break progress per tick (65535 = 1).
    const p = packet.position, data = Number(packet.data);
    if (packet.event === "block_start_break" && this.mining && finite(p) && data > 0
      && Math.floor(p.x) === this.mining.position.x && Math.floor(p.y) === this.mining.position.y && Math.floor(p.z) === this.mining.position.z) {
      this.mining.duration = Math.ceil(65535 / data) * 50;
    }
  }

  onUpdateBlock(packet: any): void {
    if (!finite(packet.position) || (packet.layer ?? 0) !== 0) return;
    const t = this.lastTarget?.position;
    if (t && Math.abs(packet.position.x - t.x) + Math.abs(packet.position.y - t.y) + Math.abs(packet.position.z - t.z) <= 1) this.activity.changes++;
    const id = key(chunk(packet.position));
    let section = this.sections.get(id);
    if (section && Number.isInteger(packet.block_runtime_id)) {
      // Empty arrays stand for explicit all-air sections. Materialize lazily.
      if (!section.length) {
        if (!this.registry) {
          this.airUpdates.set(key(packet.position), { position: { ...packet.position }, block_runtime_id: packet.block_runtime_id });
          if (this.airUpdates.size > 1024) { this.sections.clear(); this.airUpdates.clear(); }
          return;
        }
        this.sections.set(id, section = new Uint32Array(4096).fill(this.air));
      }
      const { x, y, z } = packet.position;
      section[((x & 15) << 8) | ((z & 15) << 4) | (y & 15)] = packet.block_runtime_id >>> 0;
    }
  }

  onEntity(name: string, packet: any): void {
    if (name === "remove_entity") {
      for (const [id, entity] of this.entities) if (entity.unique === String(packet.entity_id_self)) this.entities.delete(id);
      return;
    }
    const runtime = packet.runtime_entity_id ?? packet.runtime_id;
    if (name === "move_entity_delta") {
      const old = this.entities.get(String(runtime));
      if (!old) return;
      packet = { ...packet, position: { x: packet.x ?? old.position.x, y: packet.y ?? old.position.y, z: packet.z ?? old.position.z } };
    }
    if (runtime == null || String(runtime) === String(this.sender.localEntityId) || !finite(packet.position)) return;
    const id = String(runtime), old = this.entities.get(id);
    if (!old && name !== "add_entity" && name !== "add_player") return;
    const view = this.sender.playerView;
    if (!view || Math.hypot(packet.position.x - view.position.x, packet.position.y - view.position.y, packet.position.z - view.position.z) > 12) { this.entities.delete(id); return; }
    const data = this.registry?.entitiesByName?.[String(packet.entity_type).replace("minecraft:", "")];
    // Other players are never click targets.
    if (!old && name === "add_player") return;
    this.entities.set(id, { runtime: BigInt(runtime), unique: String(packet.unique_id ?? packet.entity_id_self ?? old?.unique),
      kind: old?.kind ?? String(packet.entity_type ?? "").replace("minecraft:", ""),
      position: name === "add_player" || name === "move_player" ? { ...packet.position, y: packet.position.y - 1.62 } : { ...packet.position },
      width: old?.width ?? data?.width ?? 0.6, height: old?.height ?? data?.height ?? 1.8 });
    if (this.entities.size > 128) this.entities.delete(this.entities.keys().next().value!);
  }

  observeMetadata(packet: any): void {
    if (String(packet.runtime_entity_id) !== String(this.sender.localEntityId)) return;
    const flags = packet.metadata?.find((v: any) => v.key === "flags" || v.key === 0)?.value;
    if (flags && typeof flags === "object" && typeof (flags.using_item ?? flags.usingitem) === "boolean") this.usingItem = flags.using_item ?? flags.usingitem;
    else if (typeof flags === "bigint") this.usingItem = (flags & 16n) !== 0n;
  }

  private requestSections(view: PlayerView, now: number): void {
    // Complete chunks arrive by themselves; only ask a server in request mode.
    if (!this.subchunkRequests) return;
    const center = chunk(view.position), requests: Array<Vec & { dx: number; dy: number; dz: number }> = [];
    for (const [id] of this.sections) { const [x, y, z] = id.split(",").map(Number); if (!this.nearby({ x, y, z })) this.sections.delete(id); }
    for (const [id] of this.pending) { const [x, y, z] = id.split(",").map(Number); if (!this.nearby({ x, y, z })) this.pending.delete(id); }
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) {
      const p = { x: center.x + x, y: center.y + y, z: center.z + z }, id = key(p);
      if (p.y < -4 || p.y > 19 || this.sections.has(id) || now - (this.pending.get(id) ?? -Infinity) < 2000) continue;
      // Older codecs name these dx/dy/dz, newer codecs use vec3i8 x/y/z.
      requests.push({ x, y, z, dx: x, dy: y, dz: z }); this.pending.set(id, now);
    }
    if (requests.length) this.sender.packet("subchunk_request", { dimension: this.dimension, origin: center, requests });
  }

  private target(view: PlayerView): { block: any; position: Vec; runtime: number; distance: number; face: number; point: Vec } | null | undefined {
    const d = view.direction, o = view.position;
    const visited = new Set<string>();
    for (let distance = 0; distance <= 5; distance += 0.05) {
      const p = { x: Math.floor(o.x + d.x * distance), y: Math.floor(o.y + d.y * distance), z: Math.floor(o.z + d.z * distance) };
      const id = key(p); if (visited.has(id)) continue; visited.add(id);
      const section = this.sections.get(key(chunk(p)));
      if (!section) { this.idleReason = `Weltdaten fehlen bei Block ${id} (Abschnitt ${key(chunk(p))})`; return undefined; }
      const runtime = section.length ? section[((p.x & 15) << 8) | ((p.z & 15) << 4) | (p.y & 15)] : this.air;
      const data = this.registry.blocksByRuntimeId[runtime] ?? this.registry.blocksByRuntimeId[runtime | 0];
      // Server-defined (custom) blocks are real blocks: aim at them as full cubes.
      const block = data ? this.Block.fromStateId(data.stateId, 0)
        : { name: `Server-Block ${runtime}`, shapes: [[0, 0, 0, 1, 1, 1]], digTime: () => 1000 };
      // The crosshair aims at outline shapes too: a cobweb, grass or a flower
      // is clicked although it has no collision box (like the vanilla client).
      const shapes: number[][] = block.shapes?.length ? block.shapes : OUTLINE_ONLY(block.name) ? [[0, 0, 0, 1, 1, 1]] : [];
      const hits = shapes.map((s: number[]) => intersect(o, d,
        { x: p.x + s[0], y: p.y + s[1], z: p.z + s[2] }, { x: p.x + s[3], y: p.y + s[4], z: p.z + s[5] }))
        .filter((h): h is { distance: number; face: number } => !!h && h.distance <= 5).sort((a, b) => a.distance - b.distance);
      if (hits.length) { const hit = hits[0]; return { block, position: p, runtime, ...hit,
        point: { x: o.x + d.x * hit.distance, y: o.y + d.y * hit.distance, z: o.z + d.z * hit.distance } }; }
    }
    return null;
  }

  tick(now: number): InputFrame {
    this.idleReason = "";
    const frame = this.input(now);
    if (this.mode === "off") return frame;
    for (const action of (frame.blockActions ?? []) as Array<{ action?: string }>) {
      if (action.action === "start_break") this.activity.start++;
      else if (action.action === "continue_break") this.activity.cont++;
      else if (action.action === "predict_break") this.activity.predict++;
    }
    this.reportActivity(now);
    if (frame.blockActions?.length || frame.transaction || this.idleReason === "attack") this.activeAt = now;
    else if (this.idleReason && now - this.activeAt >= 15_000 && now - this.reportedAt >= 60_000) {
      this.reportedAt = now;
      emit({ type: "warning", message: `Auto-Button (${this.mode}) tut nichts: ${this.idleReason}; ${this.describe()}` });
    }
    return frame;
  }

  /** Clicks are sent but the server changes nothing: say what was sent. */
  private reportActivity(now: number): void {
    if (now - this.activityAt < 60_000) return;
    const a = this.activity;
    this.activityAt = now; this.activity = { start: 0, cont: 0, predict: 0, use: 0, changes: 0, serverBreak: 0 };
    if (a.changes > 0 || a.start + a.cont + a.predict + a.use === 0) return;
    emit({ type: "warning", message: `Auto-Button (${this.mode}) Bedrock sendet, aber der Server ändert nichts: Ziel ${this.lastTarget?.label ?? "keins (Luft)"}`
      + `${this.mining ? `, Abbauzeit ${(this.mining.duration / 1000).toFixed(1)}s` : ""}; in 60s gesendet: Abbau-Start ${a.start}, weiter ${a.cont}, fertig ${a.predict}, Rechtsklicks ${a.use}; `
      + `Blockänderungen am Ziel 0; Abbau-Bestätigungen vom Server ${a.serverBreak}; Hand ${JSON.stringify(this.inventory.mouseHand?.item?.network_id ?? null)}; ${this.describe()}` });
  }

  private describe(): string {
    const view = this.sender.playerView, c = this.chunkStats;
    const look = view ? `Position ${[view.position.x, view.position.y, view.position.z].map(n => n.toFixed(1)).join(",")}, Blick ${[view.direction.x, view.direction.y, view.direction.z].map(n => n.toFixed(2)).join(",")}` : "Position unbekannt";
    return `${look}; Dimension ${this.dimension}; Chunks empfangen ${c.received}, gespeichert ${c.stored}, letzte Abschnittszahl ${String(c.lastCount)}, `
      + `Länge ${c.lastLength}, Anfang ${c.lastHead || "–"}${c.lastError ? `, Fehler: ${c.lastError}` : ""}; Abschnitte ${this.sections.size}; `
      + `Hash-IDs ${String(this.hashedIds)}; eigene Server-Blöcke ${this.customBlocks}${this.customNames ? ` (${this.customNames})` : ""}; Block am Kopf ${view ? this.blockName(view.position) : "?"}; `
      + `unter den Füßen ${view ? this.blockName({ x: view.position.x, y: view.position.y - 2.62, z: view.position.z }) : "?"}; im Blick ${view ? this.rayNames(view) : "?"}; Registry ${this.registry ? "ok" : "fehlt"}`;
  }

  /** Distinct blocks along the view ray up to 5 blocks, with their positions. */
  private rayNames(view: PlayerView): string {
    const out: string[] = []; const seen = new Set<string>();
    for (let d = 0.25; d <= 5; d += 0.25) {
      const p = { x: view.position.x + view.direction.x * d, y: view.position.y + view.direction.y * d, z: view.position.z + view.direction.z * d };
      const id = key({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
      if (seen.has(id)) continue; seen.add(id);
      out.push(`${this.blockName(p)}@${id}`);
    }
    return out.join(" / ");
  }

  private blockName(p: Vec): string {
    const b = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    const section = this.sections.get(key(chunk(b)));
    if (!section || !this.registry) return "unbekannt";
    const runtime = section.length ? section[((b.x & 15) << 8) | ((b.z & 15) << 4) | (b.y & 15)] : this.air;
    return (this.registry.blocksByRuntimeId[runtime] ?? this.registry.blocksByRuntimeId[runtime | 0])?.name ?? `ID ${runtime}`;
  }

  private input(now: number): InputFrame {
    if (!this.flushRelease()) { this.idleReason = "Loslassen noch nicht gesendet"; return {}; }
    const view = this.sender.playerView;
    if (!view || !this.registry) { this.idleReason = !view ? "eigene Position unbekannt" : "Block-Registry fehlt"; return {}; }
    if (this.mode === "off") { if (now <= this.worldLookupUntil) this.requestSections(view, now); return {}; }
    this.requestSections(view, now);
    const hand = this.inventory.mouseHand;
    if (!hand || this.inventory.mouseBlocked) { this.idleReason = !hand ? "Item in der Hand unbekannt (Inventar nicht synchronisiert)" : "Menü offen oder Inventar wird synchronisiert"; return {}; }
    const target = this.target(view);
    // Unknown world data cannot safely become a click through a wall.
    if (target === undefined) return {};
    this.lastTarget = target ? { label: `${target.block.name} bei ${key(target.position)}`, position: target.position } : null;
    // Only living mobs are click targets. Attacking XP orbs, arrows or items
    // (e.g. at a skeleton spawner) makes the Java server kick the player.
    const entity = [...this.entities.values()].filter(entity => ATTACKABLE.has(String(this.registry.entitiesByName?.[entity.kind]?.type ?? "")))
      .map(entity => ({ entity, hit: intersect(view.position, view.direction,
      { x: entity.position.x - entity.width / 2, y: entity.position.y, z: entity.position.z - entity.width / 2 },
      { x: entity.position.x + entity.width / 2, y: entity.position.y + entity.height, z: entity.position.z + entity.width / 2 }) }))
      .filter(({ hit }) => hit && hit.distance <= 3 && hit.distance < (target?.distance ?? 5))
      .sort((a, b) => a.hit!.distance - b.hit!.distance)[0];
    if (entity) {
      this.idleReason = "attack";
      if (now >= this.lastAttack && this.sender.packet("inventory_transaction", { transaction: { legacy: { legacy_request_id: 0 }, actions: [], transaction_type: "item_use_on_entity",
        transaction_data: { entity_runtime_id: entity.entity.runtime, action_type: this.mode === "left" ? "attack" : "interact",
          hotbar_slot: hand.slot, hand: "main_hand", held_item: hand.item, player_pos: view.position, click_pos: { x: 0, y: entity.entity.height / 2, z: 0 } } } })) this.lastAttack = now + (this.mode === "left" ? 500 : 200);
      if (this.mining) {
        const previous = this.mining;
        return { blockActions: [{ action: "abort_break", position: previous.position, face: previous.face }], sent: () => { this.mining = null; } };
      }
      return {};
    }
    if (this.mode === "right") {
      if (this.usingItem || now < this.useUntil) { this.idleReason = "attack"; return {}; }
      // Holding right in the air uses the item once (eat, draw a bow) and keeps it in use.
      if (!target && this.useRequested) { this.idleReason = "attack"; return {}; }
      const p = target?.position ?? { x: 0, y: 0, z: 0 };
      // Geyser handles block/air clicks only as their own InventoryTransaction
      // packet (like the vanilla client); inside PlayerAuthInput it only
      // accepts break_block and ignores everything else.
      const sent = this.sender.packet("inventory_transaction", { transaction: { legacy: { legacy_request_id: 0 }, transaction_type: "item_use", actions: [],
        transaction_data: {
          action_type: target ? "click_block" : "click_air", trigger_type: "player_input", block_position: p,
          face: target?.face ?? 0, hotbar_slot: hand.slot, hand: "main_hand", held_item: hand.item,
          player_pos: view.position, click_pos: target ? { x: target.point.x - p.x, y: target.point.y - p.y, z: target.point.z - p.z } : { x: 0, y: 0, z: 0 },
          block_runtime_id: target?.runtime ?? 0, client_prediction: "success", client_cooldown_state: "off",
        } } });
      if (sent) {
        // Vanilla repeats a held right click every 4 ticks; Geyser drops repeats within 110ms.
        this.useUntil = now + 200; this.useRequested = true; this.lastUseHand = hand; this.activity.use++;
      }
      this.idleReason = "attack";
      return {};
    }
    const actions: object[] = [];
    if (this.mining && (!target || key(this.mining.position) !== key(target.position) || this.mining.runtime !== target.runtime)) {
      actions.push({ action: "abort_break", position: this.mining.position, face: this.mining.face }); this.mining = null;
    }
    if (target) {
      const action = { position: target.position, face: target.face };
      if (!this.mining) {
        const duration = target.block.digTime(hand.item.network_id, false, false, false);
        actions.push({ ...action, action: "start_break" });
        return { blockActions: actions, sent: () => { this.mining = { ...action, runtime: target.runtime, started: now, duration }; } };
      }
      if (now - this.mining.started >= this.mining.duration) {
        actions.push({ ...action, action: "predict_break" });
        // Await the authoritative update; retry rejected predictions after 1s.
        return { blockActions: actions, sent: () => { if (this.mining) this.mining.started = now + 1000 - this.mining.duration; } };
      }
      actions.push({ ...action, action: "continue_break" });
    }
    if (!actions.length) this.idleReason = "kein Block im Blickfeld (Luft bis 5 Blöcke)";
    return actions.length ? { blockActions: actions } : {};
  }

  itemName(networkId: number): string {
    if (!this.registry && this.startGameData) this.initializeRegistry();
    const name = this.registry?.items?.[networkId]?.name;
    return name ? `minecraft:${name.replace(/^minecraft:/, "")}` : `bedrock:${networkId}`;
  }

  cancelSpawner(): void { this.worldGeneration++; this.worldLookupUntil = 0; }

  /** Find a real, unobstructed spawner within reach; never walk or click
   * unknown blocks. Missing world sections get one bounded acquisition window. */
  async openNearestSpawner(crouch: boolean): Promise<boolean> {
    if (!this.registry && this.startGameData) this.initializeRegistry();
    if (!this.registry) return false;
    const generation = this.worldGeneration;
    this.worldLookupUntil = Date.now() + 2500;
    while (Date.now() < this.worldLookupUntil && generation === this.worldGeneration) {
      const view = this.sender.playerView, hand = this.inventory.mouseHand;
      if (!view || !hand) return false;
      this.requestSections(view, Date.now());
      const candidates: Array<{ position: Vec; distance: number }> = [];
      for (let x = -4; x <= 4; x++) for (let y = -4; y <= 4; y++) for (let z = -4; z <= 4; z++) {
        const position = { x: Math.floor(view.position.x) + x, y: Math.floor(view.position.y) + y, z: Math.floor(view.position.z) + z };
        const section = this.sections.get(key(chunk(position)));
        if (!section?.length) continue;
        const runtime = section[((position.x & 15) << 8) | ((position.z & 15) << 4) | (position.y & 15)];
        const block = this.registry.blocksByRuntimeId[runtime] ?? this.registry.blocksByRuntimeId[runtime | 0];
        const name = block && this.Block.fromStateId(block.stateId, 0).name;
        const distance = Math.hypot(position.x + 0.5 - view.position.x, position.y + 0.5 - view.position.y, position.z + 0.5 - view.position.z);
        if (/^(?:mob_)?spawner$/.test(name ?? "") && distance <= 4.5) candidates.push({ position, distance });
      }
      for (const candidate of candidates.sort((a, b) => a.distance - b.distance)) {
        const p = candidate.position, distance = candidate.distance;
        const direction = { x: (p.x + 0.5 - view.position.x) / distance, y: (p.y + 0.5 - view.position.y) / distance, z: (p.z + 0.5 - view.position.z) / distance };
        const target = this.target({ position: view.position, direction });
        if (!target || key(target.position) !== key(p)) continue;
        if (crouch) { this.sender.setSneak(false); this.sender.tickInput(); }
        try {
          return this.sender.packet("inventory_transaction", { transaction: { legacy: { legacy_request_id: 0 }, actions: [], transaction_type: "item_use",
            transaction_data: { action_type: "click_block", trigger_type: "player_input", block_position: p, face: target.face,
              hotbar_slot: hand.slot, hand: "main_hand", held_item: hand.item, player_pos: view.position,
              click_pos: { x: target.point.x - p.x, y: target.point.y - p.y, z: target.point.z - p.z },
              block_runtime_id: target.runtime, client_prediction: "failure", client_cooldown_state: "off" } } });
        } finally { if (crouch) this.sender.setSneak(true, true); }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
}
