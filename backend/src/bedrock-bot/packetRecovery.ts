import { createRequire } from "node:module";
import type { BedrockInventory } from "./inventory.js";

const require = createRequire(import.meta.url);
const minecraftData = require("minecraft-data") as (version: string) => {
  version: { version: number };
  protocol: { types: { mcpe_packet: [string, Array<{ name: string; type: [string, { mappings: Record<string, string> }] }>] } };
};

function unsignedVarint(buffer: Buffer, offset: number): { value: number; size: number } {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    if (offset + index >= buffer.length) throw new Error("Bedrock: incomplete packet length/header VarInt");
    const byte = buffer[offset + index];
    if (index === 4 && (byte & 0xf0) !== 0) throw new Error("Bedrock: invalid packet length/header VarInt");
    value += (byte & 0x7f) * 2 ** (7 * index);
    if ((byte & 0x80) === 0) return { value, size: index + 1 };
  }
  throw new Error("Bedrock: invalid packet length/header VarInt");
}

/** A decrypted/decompressed batch must contain complete length-prefixed packets.
 * Upstream allocates the advertised length even if fewer bytes remain, exposing
 * an uninitialized tail to the NBT decoder. Reject the entire bad batch first. */
export function splitBedrockFrames(buffer: Buffer): Buffer[] {
  const spans: Array<[number, number]> = [];
  let offset = 0;
  while (offset < buffer.length) {
    const { value: length, size } = unsignedVarint(buffer, offset);
    offset += size;
    if (length > buffer.length - offset) {
      throw new Error(`Bedrock: incomplete batch packet (${length} bytes declared, ${buffer.length - offset} available)`);
    }
    spans.push([offset, offset + length]);
    offset += length;
  }
  return spans.map(([start, end]) => Buffer.from(buffer.subarray(start, end)));
}

export function installBedrockFrameValidation(): void {
  const { Framer } = require("bedrock-protocol/src/transforms/framer") as {
    Framer: { getPackets: typeof splitBedrockFrames };
  };
  Framer.getPackets = splitBedrockFrames;
}

/** bedrock-protocol reserves 512 kB to unpack every batch, however small. At
 * dozens of batches per second that keeps the garbage collector busy. */
export function installBedrockInflate(): void {
  const zlib = require("node:zlib") as { inflateRawSync(data: Buffer, options?: { chunkSize?: number }): Buffer };
  const inflate = zlib.inflateRawSync;
  zlib.inflateRawSync = (data, options) => inflate(data,
    options?.chunkSize === 512_000 ? { ...options, chunkSize: Math.min(512_000, Math.max(16_384, data.length * 6)) } : options);
}

type Reader = (buffer: Buffer, offset: number) => { value: any; size: number };

/**
 * bedrock-protocol ignores the length in front of an item's extra data (name,
 * lore, components). One item it cannot read then shifts everything behind it
 * and the whole inventory is lost, so AutoSell waits forever. With the length
 * such an item only loses its extra data; id, count and stack id stay usable.
 */
export function installTolerantItems(deserializer: unknown, onUnreadable: (networkId: number, reason: string) => void): void {
  const ctx = (deserializer as { proto: { readCtx: Record<string, Reader> & { ShieldItemID?: number } } }).proto.readCtx;
  if (!ctx.ItemV4 || !ctx.ItemExtraDataWithoutBlockingTick) return;
  const strict = String(ctx.ItemV4);
  // Only the known layout: ... block_runtime_id, then the length-prefixed extra data.
  if (!/block_runtime_id, extra \}/.test(strict)) return;
  ctx.ItemV4 = (buffer, offset) => {
    const start = offset;
    const read = (type: string) => { const result = ctx[type](buffer, offset); offset += result.size; return result.value; };
    const network_id = read("li16"), count = read("lu16"), metadata = read("varint"), has_stack_id = read("bool");
    const stack_id = has_stack_id ? read("zigzag32") : undefined, block_runtime_id = read("varint"), length = read("varint") as number;
    let extra: unknown;
    if (length > 0) {
      const end = offset + length;
      if (end > buffer.length) throw new Error(`Item ${network_id}: extra data is longer than the packet`);
      const type = network_id === ctx.ShieldItemID ? "ItemExtraDataWithBlockingTick" : "ItemExtraDataWithoutBlockingTick";
      try { extra = ctx[type](buffer.subarray(offset, end), 0).value; }
      catch (error) {
        extra = { has_nbt: false, nbt: undefined, can_place_on: [], can_destroy: [], blocking_tick: 0n };
        onUnreadable(network_id, error instanceof Error ? error.message : String(error));
      }
      offset = end;
    }
    return { value: { network_id, count, metadata, has_stack_id, stack_id, block_runtime_id, extra }, size: offset - start };
  };
}

export type BedrockDecodeClient = {
  options: { version: string; protocolVersion?: number };
  deserializer: { parsePacketBuffer(packet: Buffer): unknown };
};

class BedrockPacketReadError extends Error {
  constructor(
    readonly packetName: string | null,
    id: number | null,
    bytes: number,
    version: string,
    protocol: number,
    readonly decodeMessage: string,
    cause: unknown,
  ) {
    super(`Bedrock packet ${packetName ?? "unknown"} (${id == null ? "unknown ID" : `0x${id.toString(16)}`}; ${bytes} bytes; version ${version}; protocol ${protocol}): ${decodeMessage}`, { cause });
    this.name = "BedrockPacketReadError";
  }
}

// None of these packets changes encryption, protocol state, the local player's
// position or an item registry. Their failed NBT payload is never partly applied.
const recoverableGamePackets = new Set([
  "add_player", "add_entity", "add_item_entity", "mob_equipment", "mob_armor_equipment",
  "set_entity_data", "crafting_data", "crafting_event", "update_trade", "update_equipment",
  "available_entity_identifiers", "level_event_generic", "structure_template_data_export_response",
  "position_tracking_db_broadcast", "creative_content", "sync_entity_property", "add_volume_entity",
  "editor_network", "jigsaw_structure_data", "update_block_properties", "block_entity_data",
  "inventory_content", "inventory_slot", "inventory_transaction",
]);
const inventoryPackets = new Set(["inventory_content", "inventory_slot", "inventory_transaction"]);

// Packets the bot or bedrock-protocol actually reads. A decode failure there
// stays fatal (state would silently diverge); every other packet is only
// skipped. A newer server (e.g. 26.70 talking to a 26.60 client) changes
// packets like server_script_debug_drawer that the bot never uses, and one
// such packet must not end the session in an endless reconnect loop.
const usedPackets = new Set([
  "network_settings", "server_to_client_handshake", "resource_packs_info", "resource_pack_stack", "play_status", "start_game",
  "item_registry", "disconnect", "transfer", "respawn", "change_dimension", "move_player", "network_stack_latency",
  "block_entity_data", "inventory_content", "inventory_slot", "inventory_transaction", "container_open", "container_close",
  "item_stack_response", "mob_equipment", "subchunk", "level_chunk", "update_block", "update_subchunk_blocks",
  "add_entity", "add_player", "move_entity", "move_entity_delta", "remove_entity", "set_entity_data", "text", "level_event",
]);

/** Read to notice the bot's own death, but not essential: a failure to decode one is only skipped. */
const optionalPackets = new Set(["update_attributes", "set_health", "death_info"]);

/** Of these only the entry about the bot itself is read. */
const ownEntityPackets = new Set(["set_entity_data", "mob_equipment", "update_attributes"]);

/**
 * Drops packets the bot never reads before they are decoded. Sounds, particles
 * and other entities' data are most of the traffic at a farm, and a newer
 * server's unknown packets cannot fail to decode when nobody decodes them.
 */
export function installBedrockPacketFilter(
  client: { options: { version: string }; readPacket(packet: Buffer): void },
  localEntityId: () => bigint | null,
  onSkipped: (name: string) => void,
): void {
  const names = minecraftData(`bedrock_${client.options.version}`).protocol.types.mcpe_packet[1].find(field => field.name === "name")!.type[1].mappings;
  const read = client.readPacket.bind(client);
  client.readPacket = packet => {
    let name: string | undefined;
    try {
      const header = unsignedVarint(packet, 0);
      name = names[header.value & 0x3ff];
      if (!name || (!usedPackets.has(name) && !optionalPackets.has(name))) { onSkipped(name ?? "unknown"); return; }
      const own = localEntityId();
      if (own !== null && ownEntityPackets.has(name) && unsignedVarint64(packet, header.size) !== own) { onSkipped(name); return; }
    } catch { /* Malformed packets keep their normal error handling. */ }
    read(packet);
  };
}

function unsignedVarint64(buffer: Buffer, offset: number): bigint {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    const byte = buffer[offset + index];
    if (byte === undefined) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * index);
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error("Bedrock: invalid entity id VarInt");
}

/** Keep the original strict decoder. Only a complete, identified game packet
 * with an Invalid-tag NBT error may be discarded after the player has spawned. */
export class BedrockPacketRecovery {
  private lastWarningAt = -Infinity;
  private lastInventoryWarningAt = -Infinity;
  private skipped = 0;
  private unusedWarned = new Set<string>();

  constructor(
    client: BedrockDecodeClient,
    private inventory: BedrockInventory,
    private isSpawned: () => boolean,
    private warn: (message: string) => void,
  ) {
    const version = client.options.version;
    const data = minecraftData(`bedrock_${version}`);
    const names = data.protocol.types.mcpe_packet[1].find(field => field.name === "name")!.type[1].mappings;
    const protocol = client.options.protocolVersion ?? data.version.version;
    const parse = client.deserializer.parsePacketBuffer.bind(client.deserializer);
    client.deserializer.parsePacketBuffer = (packet: Buffer) => {
      try {
        return parse(packet);
      } catch (error) {
        let id: number | null = null;
        try { id = unsignedVarint(packet, 0).value & 0x3ff; } catch { /* malformed headers remain fatal */ }
        const message = error instanceof Error ? error.message : String(error);
        throw new BedrockPacketReadError(id == null ? null : names[id] ?? null, id, packet.length, version, protocol, message, error);
      }
    };
  }

  recover(error: unknown): boolean {
    if (error instanceof BedrockPacketReadError && this.isSpawned() && (!error.packetName || !usedPackets.has(error.packetName))) {
      // Length-prefixed in its batch: skipping it never misaligns the next packet.
      const name = error.packetName ?? "unknown";
      if (!this.unusedWarned.has(name)) {
        this.unusedWarned.add(name);
        this.warn(`Bedrock: packet ${name} from the server could not be read and is ignored (the bot does not need it); ${error.message}`);
      }
      return true;
    }
    if (!(error instanceof BedrockPacketReadError) || !this.isSpawned() ||
      !error.packetName || !recoverableGamePackets.has(error.packetName) ||
      !/\bInvalid tag:\s*\d+\s*>\s*20\b/.test(error.decodeMessage)) return false;

    const inventoryError = inventoryPackets.has(error.packetName);
    if (inventoryError) this.inventory.invalidateAfterDecodeFailure();
    if (error.packetName === "block_entity_data") this.inventory.clearMenuTitles();
    this.skipped++;
    const lastWarning = inventoryError ? this.lastInventoryWarningAt : this.lastWarningAt;
    if (Date.now() - lastWarning >= 600_000) {
      if (inventoryError) this.lastInventoryWarningAt = Date.now();
      else this.lastWarningAt = Date.now();
      this.warn(`Bedrock: invalid NBT packet dropped; the connection goes on; ${error.message}; ${this.skipped} dropped in total${inventoryError ? "; AutoSell waits for complete inventory data" : ""}`);
    }
    return true;
  }
}
