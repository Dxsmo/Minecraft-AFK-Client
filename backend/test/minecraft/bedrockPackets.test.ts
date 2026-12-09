import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotSender } from "../../src/bedrock-bot/send.js";
import { BehaviorState } from "../../src/bedrock-bot/behaviors.js";
import { BedrockInventory, type BedrockItem } from "../../src/bedrock-bot/inventory.js";
import { BedrockAutoButton, decodeMouseSubchunk } from "../../src/bedrock-bot/autoButton.js";
const require = createRequire(import.meta.url);
const { createSerializer } = require("bedrock-protocol/src/transforms/serializer");
const { Versions } = require("bedrock-protocol/src/options") as { Versions: Record<string, number> };

function inputFlag(params: any, flag: string): boolean {
  return Array.isArray(params.input_data) ? params.input_data.includes(flag) : params.input_data?.[flag] === true;
}

function setup(version = "1.21.130") {
  const serializer = createSerializer(version);
  const packets: Array<{ name: string; params: any }> = [];
  const queue = vi.fn((name: string, params: object) => {
    const bytes = serializer.createPacketBuffer({ name, params });
    packets.push(serializer.proto.parsePacketBuffer("mcpe_packet", bytes).data);
  });
  const sender = new BotSender({ queue, write: queue, versionGreaterThanOrEqualTo: v => Versions[version] >= Versions[v] }, "Bot");
  sender.setRuntimeEntityId(123n);
  sender.updatePosition({ x: 12, y: 70.62, z: -4 }, 20, 90);
  return { sender, packets, queue, inventory: new BedrockInventory(sender) };
}
const empty = (): BedrockItem => ({ network_id: 0 });
const stack = (stackId = 99, count = 64): BedrockItem => ({
  network_id: 1, count, metadata: 0, has_stack_id: 1, stack_id: stackId, block_runtime_id: 0,
  extra: { has_nbt: "false", can_place_on: [], can_destroy: [] },
});
function open(inventory: BedrockInventory, items = [stack()]) {
  inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, (_, i) => items[i] ?? empty()) });
  inventory.request(Date.now());
  inventory.onOpen({ window_id: "first", window_type: "container" });
  inventory.onContent({ window_id: "first", input: Array.from({ length: 27 }, empty) });
}
function ack(inventory: BedrockInventory, requestId: number, source: number, destination: number, count = 64) {
  inventory.onResponse({ responses: [{ status: "ok", request_id: requestId, containers: [
    { slot_type: { container_id: "hotbar_and_inventory" }, slots: [{ slot: source, count: 0, item_stack_id: 0 }] },
    { slot_type: { container_id: "container" }, slots: [{ slot: destination, count, item_stack_id: 100 + destination }] },
  ] }] });
}

describe("Bedrock automation with the installed wire codec", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each(["1.21.130", "1.26.51", "1.26.60"])("drops spawner stacks through an acknowledged current-menu request in %s", version => {
    const { inventory, packets } = setup(version);
    inventory.onOpen({ window_id: "first", window_type: "container" });
    inventory.onContent({ window_id: "first", input: [stack(91), stack(92)] });
    const before = inventory.snapshot(() => "minecraft:stone");
    inventory.clickMenu(before.menuId, 0, "drop");
    const request = packets.at(-1)!;
    expect(request.name).toBe("item_stack_request");
    expect(request.params.requests[0].actions[0]).toMatchObject({ type_id: "drop", count: 64, source: { slot: 0, stack_id: 91 } });
    expect(inventory.snapshot(() => "minecraft:stone").slots[0].count).toBe(64);
    inventory.onResponse({ responses: [{ status: "ok", request_id: request.params.requests[0].request_id,
      containers: [{ slot_type: { container_id: "container" }, slots: [{ slot: 0, count: 0, item_stack_id: 0 }] }] }] });
    expect(inventory.snapshot(() => "minecraft:stone").slots.map(slot => slot.slot)).toEqual([1]);
    inventory.onOpen({ window_id: "first", window_type: "container" });
    inventory.onContent({ window_id: "first", input: [stack()] });
    expect(() => inventory.clickMenu(before.menuId, 0, "drop")).toThrow("nicht mehr");
    const current = inventory.snapshot(() => "minecraft:stone");
    inventory.clickMenu(current.menuId, 0, "left");
    // A normal left click takes the whole stack (the spawner plugin moves it to the inventory).
    expect(packets.at(-1)!.params.requests[0].actions[0]).toMatchObject({ type_id: "take", count: 64, destination: { slot_type: { container_id: "cursor" } } });
  });

  it("drops a stack from the player inventory while a spawner menu is open", () => {
    const { inventory, packets } = setup("1.26.51");
    inventory.onContent({ window_id: 0, input: Array.from({ length: 36 }, (_, i) => i === 3 ? stack(77) : { network_id: 0 }) });
    inventory.onOpen({ window_id: "first", window_type: "container" });
    inventory.onContent({ window_id: "first", input: [stack(91), { network_id: 0 }] });
    const snapshot = inventory.snapshot(() => "minecraft:bone");
    expect(snapshot.playerSlots[0]).toBe(2);
    inventory.clickMenu(snapshot.menuId, 2 + 3, "drop");
    const request = packets.at(-1)!.params.requests[0];
    expect(request.actions[0]).toMatchObject({ type_id: "drop", count: 64, source: { slot_type: { container_id: "hotbar_and_inventory" }, slot: 3, stack_id: 77 } });
    inventory.onResponse({ responses: [{ status: "ok", request_id: request.request_id,
      containers: [{ slot_type: { container_id: "hotbar_and_inventory" }, slots: [{ slot: 3, count: 0, item_stack_id: 0 }] }] }] });
    expect(inventory.snapshot(() => "minecraft:bone").slots.map(slot => slot.slot)).toEqual([0]);
    expect(() => inventory.clickMenu(snapshot.menuId, 2 + 3, "left")).toThrow();
  });

  it("encodes legacy spawner drops without predicting their completion", () => {
    const { sender, inventory, packets } = setup("1.21.130");
    sender.authoritativeInventory = false;
    inventory.onOpen({ window_id: "first", window_type: "container" });
    inventory.onContent({ window_id: "first", input: [stack()] });
    const snapshot = inventory.snapshot(() => "minecraft:stone");
    inventory.clickMenu(snapshot.menuId, 0, "drop");
    expect(packets.at(-1)!.params.transaction.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: "world_interaction", new_item: expect.objectContaining({ count: 64 }) }),
    ]));
    expect(inventory.snapshot(() => "minecraft:stone").slots).toHaveLength(1);
  });

  it("opens a reachable spawner even with auto input disabled and restores crouch", async () => {
    const { held, registry, sender, inventory, packets } = mouse("1.26.51", "right");
    const spawner = Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName.mob_spawner.defaultState)!;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: Number(spawner[0]) >>> 0 });
    held.configure("off");
    const opened = held.openNearestSpawner(true);
    // Required section is already present; this is an actual encoded click.
    expect(await opened).toBe("0,70,2");
    expect(packets.findLast(packet => packet.name === "inventory_transaction")!.params.transaction.transaction_data)
      .toMatchObject({ action_type: "click_block", block_position: { x: 0, y: 70, z: 2 } });
    sender.tickInput(); expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
  });

  it("passes over spawners of another type (skip) and prefers the one being retried", async () => {
    const { held, registry } = mouse("1.26.51", "right");
    const spawner = Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName.mob_spawner.defaultState)!;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: Number(spawner[0]) >>> 0 });
    held.onUpdateBlock({ position: { x: 3, y: 70, z: 0 }, block_runtime_id: Number(spawner[0]) >>> 0 });
    held.configure("off");
    expect(await held.openNearestSpawner(false)).toBe("0,70,2");
    expect(await held.openNearestSpawner(false, new Set(["0,70,2"]))).toBe("3,70,0");
    expect(await held.openNearestSpawner(false, new Set(["0,70,2"]), "0,70,2")).toBe("0,70,2");
  });

  it("goes through a spawner wall: one behind another is reachable once the front one is skipped", async () => {
    const { held, registry, packets } = mouse("1.26.60", "right");
    const id = (name: string) => Number(Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName[name].defaultState)![0]) >>> 0;
    // Bot eye at (0.5, 70.5, 0.5); spawners straight ahead at z 2 and z 3, and one 4 blocks up-left.
    for (const position of [{ x: 0, y: 70, z: 2 }, { x: 0, y: 70, z: 3 }, { x: -3, y: 72, z: 3 }]) held.onUpdateBlock({ position, block_runtime_id: id("mob_spawner") });
    held.configure("off");
    expect(await held.openNearestSpawner(false)).toBe("0,70,2");
    expect(await held.openNearestSpawner(false, new Set(["0,70,2"]))).toBe("0,70,3");
    expect(await held.openNearestSpawner(false, new Set(["0,70,2", "0,70,3"]))).toBe("-3,72,3");
    expect(packets.findLast(packet => packet.name === "inventory_transaction")!.params.transaction.transaction_data.block_position).toEqual({ x: -3, y: 72, z: 3 });
    // A solid block in front still hides a spawner.
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 1 }, block_runtime_id: id("stone") });
    const hidden = held.openNearestSpawner(false, new Set(["-3,72,3"]));
    for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(100);
    expect(await hidden).toBeNull();
  });

  it("opens a spawner behind a cobweb (farm cobwebs must not hide it)", async () => {
    const { held, registry, packets } = mouse("1.26.60", "right");
    const id = (name: string) => Number(Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName[name].defaultState)![0]) >>> 0;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: id("mob_spawner") });
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 1 }, block_runtime_id: id("web") });
    held.configure("off");
    expect(await held.openNearestSpawner(false)).toBe("0,70,2");
    expect(packets.findLast(packet => packet.name === "inventory_transaction")!.params.transaction.transaction_data).toMatchObject({ block_position: { x: 0, y: 70, z: 2 } });
  });

  it("never sends sub-chunk requests to a server that sends complete chunks (Geyser), also during spawner lookups", async () => {
    const test = setup("1.26.60");
    test.sender.updatePosition({ x: 0.5, y: 70.5, z: 0.5 }, 0, 0);
    const registry = require("prismarine-registry")("bedrock_1.26.60");
    const start = { itemstates: registry.writeItemStates(), block_network_ids_are_hashes: false, dimension: 0 };
    registry.handleStartGame(start);
    const held = new BedrockAutoButton(test.sender, test.inventory, "1.26.60");
    held.onStartGame(start); held.configure("left");
    test.sender.mouseInput = () => held.tick(Date.now());
    test.inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, empty) });
    // Complete chunks with 3 all-air sections (y -4..-2) around the player.
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      held.onLevelChunk({ x, z, dimension: 0, cache_enabled: false, sub_chunk_count: 3, payload: Buffer.from([9, 0, 252, 9, 0, 253, 9, 0, 254]) });
    }
    for (let i = 0; i < 5; i++) test.sender.tickInput();
    const lookup = held.openNearestSpawner(false);
    for (let i = 0; i < 30; i++) { await vi.advanceTimersByTimeAsync(100); test.sender.tickInput(); }
    expect(await lookup).toBeNull();
    expect(test.packets.filter(p => p.name === "subchunk_request")).toHaveLength(0);
    // Sections above the chunk's last section count as air, so the held
    // button still works (looking into air: no block action is invented).
    test.sender.tickInput();
    expect(test.packets.at(-1)!.params.block_action).toBeUndefined();
  });

  it("never requests sub-chunks before the server announced request mode, even before its first chunk arrives", async () => {
    const test = setup("1.26.60");
    test.sender.updatePosition({ x: 0.5, y: 70.5, z: 0.5 }, 0, 0);
    const registry = require("prismarine-registry")("bedrock_1.26.60");
    const start = { itemstates: registry.writeItemStates(), block_network_ids_are_hashes: false, dimension: 0 };
    const held = new BedrockAutoButton(test.sender, test.inventory, "1.26.60");
    held.onStartGame(start); held.configure("left");
    test.sender.mouseInput = () => held.tick(Date.now());
    test.inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, empty) });
    for (let i = 0; i < 60; i++) { await vi.advanceTimersByTimeAsync(50); test.sender.tickInput(); }
    const lookup = held.openNearestSpawner(true);
    for (let i = 0; i < 30; i++) { await vi.advanceTimersByTimeAsync(100); test.sender.tickInput(); }
    expect(await lookup).toBeNull();
    expect(test.packets.filter(p => p.name === "subchunk_request")).toHaveLength(0);
    // Nothing is known about the world: no click is invented.
    expect(test.packets.filter(p => p.params.block_action || p.name === "inventory_transaction")).toHaveLength(0);
  });

  it("accepts numbered chunk dimensions after a start_game that names the dimension (26.60)", async () => {
    const test = setup("1.26.60");
    test.sender.updatePosition({ x: 0.5, y: 70.5, z: 0.5 }, 0, 0);
    const registry = require("prismarine-registry")("bedrock_1.26.60");
    registry.handleStartGame({ itemstates: registry.writeItemStates(), block_network_ids_are_hashes: false });
    const held = new BedrockAutoButton(test.sender, test.inventory, "1.26.60");
    held.onStartGame({ itemstates: registry.writeItemStates(), block_network_ids_are_hashes: false, dimension: "overworld" }); held.configure("left");
    test.sender.mouseInput = () => held.tick(Date.now());
    test.inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, empty) });
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      held.onLevelChunk({ x, z, dimension: 0, cache_enabled: false, sub_chunk_count: 3, payload: Buffer.from([9, 0, 252, 9, 0, 253, 9, 0, 254]) });
    }
    const stone = Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName.stone.defaultState)!;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: Number(stone[0]) >>> 0 });
    test.sender.tickInput();
    expect(test.packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "start_break", position: { x: 0, y: 70, z: 2 } })]);
  });

  it("sorts server-defined blocks into the runtime palette (Geyser custom blocks shift IDs)", async () => {
    const { runtimePalette } = await import("../../src/bedrock-bot/autoButton.js");
    const states = [{ name: "b" }, { name: "b" }, { name: "a" }];
    const vanilla = { 0: { name: "b0" }, 1: { name: "b1" }, 2: { name: "a" } };
    expect(runtimePalette(states, vanilla, [])).toBeNull();
    // A custom block with 2×3 states; FNV-1 ordering decides where it goes.
    const fnv1 = (name: string) => { let h = 0xcbf29ce484222325n; for (const c of Buffer.from(name)) { h = (h * 0x100000001b3n) & 0xffffffffffffffffn; h ^= BigInt(c); } return h; };
    const custom = { name: "geyser:skull", state: { properties: [{ name: "x", enum: [0, 1] }, { name: "y", enum: [0, 1, 2] }] } };
    const palette = runtimePalette(states, vanilla, [custom])!;
    const order = ["minecraft:b", "minecraft:a", "geyser:skull"].sort((x, y) => (fnv1(x) < fnv1(y) ? -1 : 1));
    const expected: string[] = [];
    for (const name of order) expected.push(...(name === "minecraft:b" ? ["b0", "b1"] : name === "minecraft:a" ? ["a"] : Array(6).fill("custom")));
    expect(Array.from({ length: 9 }, (_, i) => palette[i]?.name ?? "custom")).toEqual(expected);
  });

  it("aims at a cobweb in front like the vanilla crosshair (no collision box, but an outline)", () => {
    const { sender, packets, held, registry } = mouse("1.26.60", "left");
    const web = Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName.web.defaultState)!;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 1 }, block_runtime_id: Number(web[0]) >>> 0 });
    sender.tickInput();
    expect(packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "start_break", position: { x: 0, y: 70, z: 1 }, face: 2 })]);
  });

  function mouse(version: string, mode: "left" | "right", hashes = false) {
    const test = setup(version);
    test.sender.updatePosition({ x: 0.5, y: 70.5, z: 0.5 }, 0, 0);
    test.sender.setSneak(true);
    const registry = require("prismarine-registry")(`bedrock_${version}`);
    const start = { itemstates: registry.writeItemStates(), block_network_ids_are_hashes: hashes, dimension: 0 };
    registry.handleStartGame(start);
    const held = new BedrockAutoButton(test.sender, test.inventory, version);
    held.onStartGame(start); held.configure(mode);
    test.sender.mouseInput = () => held.tick(Date.now());
    test.inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, empty) });
    // A vanilla server announces sub-chunk request mode in its level chunks.
    held.onLevelChunk({ x: 0, z: 0, dimension: 0, cache_enabled: false, sub_chunk_count: -2, highest_subchunk_count: 20, payload: Buffer.alloc(0) });
    test.sender.tickInput();
    const request = test.packets.find(p => p.name === "subchunk_request")!.params;
    held.onSubchunk({ cache_enabled: false, dimension: 0, origin: request.origin,
      entries: request.requests.map((p: any) => ({ dx: p.x ?? p.dx, dy: p.y ?? p.dy, dz: p.z ?? p.dz, result: "success_all_air" })) });
    const stone = Object.entries(registry.blocksByRuntimeId).find(([, b]: any) => b.stateId === registry.blocksByName.stone.defaultState)!;
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: Number(stone[0]) >>> 0 });
    return { ...test, held, registry };
  }

  // Right clicks are their own InventoryTransaction packets (Geyser ignores them inside PlayerAuthInput).
  const uses = (packets: Array<{ name: string; params: any }>) => packets
    .filter(p => p.name === "inventory_transaction" && p.params.transaction.transaction_type === "item_use").map(p => p.params.transaction.transaction_data);
  const releases = (packets: Array<{ name: string; params: any }>) => packets
    .filter(p => p.name === "inventory_transaction" && p.params.transaction.transaction_type === "item_release");

  it.each(["1.21.50", "1.21.130", "1.26.40", "1.26.51", "1.26.60"])("holds right use without release and switches exclusively to left in %s", version => {
    const { sender, packets, held } = mouse(version, "right");
    sender.tickInput();
    expect(uses(packets)[0]).toMatchObject({ action_type: "click_block", block_position: { x: 0, y: 70, z: 2 }, face: 2, held_item: { network_id: 0 } });
    expect(packets.filter(p => p.name === "player_auth_input").some(p => p.params.transaction)).toBe(false);
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(50); sender.tickInput(); }
    // Repeated like a held vanilla right click (every 200ms), never released while held.
    expect(uses(packets).length).toBeGreaterThanOrEqual(3); expect(releases(packets)).toHaveLength(0);
    held.configure("left"); sender.tickInput();
    expect(releases(packets)).toHaveLength(1);
    expect(packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "start_break" })]);
    vi.advanceTimersByTime(50); sender.tickInput();
    expect(packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "continue_break" })]);
    expect(packets.at(-1)!.params.transaction).toBeFalsy();
    expect(packets.filter(p => p.name === "player_auth_input").every(p => inputFlag(p.params, "sneak_down") && !inputFlag(p.params, "stop_sneaking"))).toBe(true);
    held.configure("off"); sender.tickInput();
    expect(packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "abort_break" })]);
    vi.advanceTimersByTime(1000); sender.tickInput();
    expect(packets.at(-1)!.params.transaction).toBeFalsy();
    expect(packets.at(-1)!.params.block_action).toBeFalsy();
  });

  it("uses hashed block IDs and resumes held input after a world reload without releasing", () => {
    const { sender, packets, held, inventory } = mouse("1.26.51", "right", true);
    sender.tickInput();
    expect(uses(packets).at(-1)!.action_type).toBe("click_block");
    inventory.onOpen({ window_id: "first", window_type: "container" });
    vi.advanceTimersByTime(300); sender.tickInput();
    expect(uses(packets)).toHaveLength(1);
    inventory.onClose({ window_id: "first" });
    held.reset(); sender.updatePosition({ x: 32.5, y: 70.5, z: 0.5 }, 0, 0, true);
    sender.tickInput();
    expect(uses(packets)).toHaveLength(1);
    // Actual Geyser-style complete chunks, all air around the camera.
    held.onLevelChunk({ x: 2, z: 0, dimension: 0, cache_enabled: false, sub_chunk_count: 3,
      payload: Buffer.from([9, 0, 3, 9, 0, 4, 9, 0, 5]) });
    sender.tickInput();
    expect(uses(packets).at(-1)!.action_type).toBe("click_air");
    expect(releases(packets)).toHaveLength(0);
  });

  it("does not restart an item held in use and releases only when the setting changes", () => {
    const { sender, packets, held } = mouse("1.26.51", "right");
    sender.tickInput();
    held.observeMetadata({ runtime_entity_id: 123n, metadata: [{ key: "flags", value: { using_item: true } }] });
    for (let i = 0; i < 40; i++) { vi.advanceTimersByTime(50); sender.tickInput(); }
    expect(uses(packets)).toHaveLength(1);
    held.configure("off");
    expect(packets.at(-1)!.params.transaction.transaction_type).toBe("item_release");
  });

  it("decodes uniform runtime palettes and rejects malformed chunk data", () => {
    expect([...decodeMouseSubchunk(Buffer.from([9, 1, 4, 1, 10]))]).toEqual(new Array(4096).fill(5));
    expect(decodeMouseSubchunk(Buffer.from([9, 1, 4, 1, 255, 255, 255, 255, 15]))[0]).toBe(0x80000000);
    // Independent network fixture: 1 bit per block, two runtime IDs (5, 7).
    const words = Buffer.alloc(512); words.writeUInt32LE(2, 0);
    const mixed = decodeMouseSubchunk(Buffer.concat([Buffer.from([9, 1, 4, 3]), words, Buffer.from([4, 10, 14])]));
    expect(mixed[0]).toBe(5); expect(mixed[1]).toBe(7); expect(mixed[4095]).toBe(5);
    for (const payload of [Buffer.alloc(0), Buffer.from([9, 1, 4, 5]), Buffer.from([7, 0]), Buffer.from([9, 1, 4, 0])]) expect(() => decodeMouseSubchunk(payload)).toThrow();
  });

  it("keeps input off until enabled and applies cached full chunks plus later block updates", () => {
    const { sender, inventory, packets } = setup("1.26.51");
    sender.updatePosition({ x: 0.5, y: 70.5, z: 0.5 }, 0, 0);
    inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, empty) });
    const held = new BedrockAutoButton(sender, inventory, "1.26.51");
    const registry = require("prismarine-registry")("bedrock_1.26.51");
    held.onStartGame({ itemstates: registry.writeItemStates(), dimension: 0 });
    sender.mouseInput = () => held.tick(Date.now());
    held.onLevelChunk({ x: 0, z: 0, dimension: 0, sub_chunk_count: 3, payload: Buffer.from([9, 0, 3, 9, 0, 4, 9, 0, 5]) });
    held.onUpdateBlock({ position: { x: 0, y: 70, z: 2 }, block_runtime_id: registry.blocksByName.stone.defaultState });
    sender.tickInput();
    expect(packets.map(p => p.name)).toEqual(["player_auth_input"]);
    expect(packets[0].params.transaction).toBeFalsy();
    held.configure("right"); sender.tickInput();
    expect(uses(packets).at(-1)).toMatchObject({ action_type: "click_block", block_position: { x: 0, y: 70, z: 2 } });
  });

  it("does not attack entities through blocks and keeps mining/attacking mutually exclusive", () => {
    const { sender, packets, held } = mouse("1.26.51", "left");
    held.onEntity("add_entity", { runtime_id: 99n, unique_id: 99n, entity_type: "minecraft:zombie", position: { x: 0.5, y: 70, z: 3 } });
    sender.tickInput();
    expect(packets.filter(p => p.name === "inventory_transaction")).toHaveLength(0);
    held.onEntity("move_entity", { runtime_entity_id: 99n, position: { x: 0.5, y: 70, z: 1.5 } });
    sender.tickInput();
    const attack = packets.find(p => p.name === "inventory_transaction")!.params.transaction;
    expect(attack).toMatchObject({ transaction_type: "item_use_on_entity", transaction_data: { action_type: "attack", entity_runtime_id: 99n } });
    expect(packets.at(-1)!.params.block_action).toEqual([expect.objectContaining({ action: "abort_break" })]);
  });

  it("never attacks XP orbs, arrows or other players, which gets a Geyser player kicked", () => {
    const { sender, packets, held } = mouse("1.26.51", "left");
    held.onEntity("add_entity", { runtime_id: 97n, unique_id: 97n, entity_type: "minecraft:xp_orb", position: { x: 0.5, y: 70, z: 1.5 } });
    held.onEntity("add_entity", { runtime_id: 98n, unique_id: 98n, entity_type: "minecraft:arrow", position: { x: 0.5, y: 70, z: 1.5 } });
    held.onEntity("add_player", { runtime_id: 96n, unique_id: 96n, position: { x: 0.5, y: 71.62, z: 1.5 } });
    for (let i = 0; i < 5; i++) sender.tickInput();
    expect(packets.filter(p => p.name === "inventory_transaction")).toHaveLength(0);
  });

  it("retries a failed release before applying the other button", () => {
    const { sender, packets, queue, held } = mouse("1.26.51", "right");
    sender.tickInput();
    queue.mockImplementationOnce(() => { throw new Error("temporary failure"); });
    held.configure("left");
    sender.tickInput();
    const last = packets.slice(-2);
    expect(last[0].params.transaction.transaction_type).toBe("item_release");
    expect(last[1].params.block_action[0].action).toBe("start_break");
  });

  it.each([false, true])("sends no game packets during a pending join with crouch=%s", crouch => {
    const { sender, packets, queue } = setup("1.26.51");
    const behavior = new BehaviorState({
      host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "",
      crouch_enabled: crouch, autosell_enabled: true, autosell_interval_seconds: 1,
    }, sender);
    behavior.enqueueChat("/home");
    behavior.checkCrouch();
    // Even if early game data already supplied an entity id and position,
    // the automation must wait for spawn instead of interfering with login.
    for (let i = 0; i < 3600; i++) { vi.advanceTimersByTime(50); behavior.onTick(); }
    behavior.updateConfig({ crouch_enabled: !crouch, autosell_enabled: true });
    behavior.onTick();
    expect(queue).not.toHaveBeenCalled();
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    expect(packets.map(packet => packet.name)).toEqual(["player_auth_input", "command_request"]);
  });

  it.each(["1.21.50", "1.21.130", "1.26.40", "1.26.51", "1.26.60"])("holds and releases sneak using auth input in %s", version => {
    const { sender, packets } = setup(version);
    sender.setSneak(true);
    for (let i = 0; i < 4; i++) expect(sender.tickInput()).toBe(true);
    expect(packets).toHaveLength(4);
    for (const { params } of packets) {
      expect(inputFlag(params, "sneak_down")).toBe(true);
      expect(params.position.x).toBe(12);
      expect(params.move_vector).toEqual({ x: 0, z: 0 });
    }
    expect(inputFlag(packets[0].params, "start_sneaking")).toBe(true);
    expect(inputFlag(packets[1].params, "start_sneaking")).toBe(false);
    sender.updatePosition({ x: 100, y: 65.62, z: 30 }, 0, 0, true);
    sender.setSneak(true); sender.tickInput();
    expect(inputFlag(packets.at(-1)!.params, "handled_teleport")).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "start_sneaking")).toBe(true);
    sender.setSneak(false); sender.tickInput();
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(false);
    expect(packets.at(-1)!.params.tick).toBe(6n);
  });

  it.each(["1.21.50", "1.21.130", "1.26.40", "1.26.51"])("reasserts sneak without any release, including failed sends, in %s", version => {
    const { sender, packets, queue } = setup(version);
    sender.setSneak(true); sender.tickInput();
    sender.setSneak(true, true);
    queue.mockImplementationOnce(() => { throw new Error("temporary failure"); });
    expect(sender.tickInput()).toBe(false);
    expect(sender.tickInput()).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
    sender.setSneak(true, true); sender.tickInput();
    expect(inputFlag(packets.at(-1)!.params, "start_sneaking")).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "sneak_current_raw")).toBe(true);
    const downstream: boolean[] = [];
    let cached = false;
    for (const { params } of packets) {
      const next = inputFlag(params, "stop_sneaking") ? false : inputFlag(params, "start_sneaking") ? true : cached;
      if (next !== cached) downstream.push(next);
      cached = next;
    }
    expect(downstream).toEqual([true]);
    expect(packets.every(packet => inputFlag(packet.params, "sneak_down") && !inputFlag(packet.params, "sneak_released_raw"))).toBe(true);
    expect(packets[2].params.tick).toBeGreaterThan(packets[1].params.tick);
    sender.setSneak(true, true); sender.tickInput();
    sender.setSneak(false); sender.tickInput(); sender.tickInput();
    expect(packets.slice(-2).every(packet => !inputFlag(packet.params, "sneak_down"))).toBe(true);
  });

  it.each(["1.26.40", "1.26.51"])("encodes modern %s crouch as a list of active flags", version => {
    const { sender, packets } = setup(version);
    sender.setSneak(true); sender.tickInput();
    expect(packets[0].params.input_data).toEqual(expect.arrayContaining(["sneaking", "sneak_down", "start_sneaking", "sneak_current_raw"]));
    expect(packets[0].params.input_data).not.toContain("stop_sneaking");
    sender.setSneak(false); sender.tickInput();
    expect(packets[1].params.input_data).toEqual(expect.arrayContaining(["stop_sneaking", "sneak_released_raw"]));
    expect(packets[1].params.input_data).not.toContain("sneak_down");
  });

  it("uses only decoded server flags for the local player's crouch confirmation", () => {
    const { sender, queue, packets } = setup();
    for (const [runtime_entity_id, sneaking, expected] of [[999n, true, null], [123n, false, false], [123n, true, true]] as const) {
      queue("set_entity_data", { runtime_entity_id, metadata: [{ key: "flags", type: "long", value: { sneaking } }], properties: { ints: [], floats: [] }, tick: 1n });
      expect(sender.observeSneakMetadata(packets.at(-1)!.params)).toBe(expected);
    }
    expect(sender.observeSneakMetadata({ runtime_entity_id: 123n, metadata: [{ key: "nametag", value: "Bot" }] })).toBeNull();
    expect(sender.observeSneakMetadata({ runtime_entity_id: "invalid", metadata: [] })).toBeNull();
  });

  it("keeps crouch held through negative metadata and teleports", () => {
    const { sender, packets } = setup();
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", crouch_enabled: true }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    behavior.onSneakStatus(true); vi.advanceTimersByTime(2100);
    behavior.onSneakStatus(false); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
    behavior.onSneakStatus(false); vi.advanceTimersByTime(50); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
    // Repeated delayed negative metadata cannot make a release appear.
    vi.advanceTimersByTime(300); behavior.onSneakStatus(false); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
    behavior.onSneakStatus(true); vi.advanceTimersByTime(2100); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
    behavior.markTeleported(); vi.advanceTimersByTime(150); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
    vi.advanceTimersByTime(50); behavior.onTick();
    expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
    expect(packets.every(packet => inputFlag(packet.params, "sneak_down") && !inputFlag(packet.params, "stop_sneaking"))).toBe(true);
  });

  it("retries input after a transient serialization failure", () => {
    const { sender, packets, queue } = setup();
    sender.setSneak(true);
    queue.mockImplementationOnce(() => { throw new Error("not ready"); });
    expect(sender.tickInput()).toBe(false);
    expect(sender.tickInput()).toBe(true);
    expect(inputFlag(packets[0].params, "start_sneaking")).toBe(true);
  });

  it.each(["1.21.50", "1.21.130", "1.26.40", "1.26.51"])("transfers actual stacks and closes only after matching acknowledgements in %s", version => {
    const { inventory, packets } = setup(version);
    open(inventory, [stack(99), stack(101, 32)]);
    inventory.tick(Date.now());
    const request = packets[0].params.requests[0];
    expect(request.actions[0]).toMatchObject({ type_id: "place", count: 64,
      source: { slot_type: { container_id: "hotbar_and_inventory" }, slot: 0, stack_id: 99 }, destination: { slot_type: { container_id: "container" }, slot: 0, stack_id: 0 } });
    inventory.onResponse({ responses: [{ request_id: -999, status: "ok" }] });
    inventory.tick(Date.now()); expect(packets).toHaveLength(2);
    ack(inventory, request.request_id, 0, 0);
    inventory.tick(Date.now());
    expect(packets[1].params.requests[0].actions[0].destination.slot).toBe(1);
    ack(inventory, packets[1].params.requests[0].request_id, 1, 1, 32);
    inventory.tick(Date.now());
    expect(packets[2].name).toBe("container_close");
    expect(inventory.busy).toBe(false);
  });

  it("uses legacy inventory transactions only when the server advertises them", () => {
    const { inventory, sender, packets } = setup(); sender.authoritativeInventory = false;
    open(inventory); inventory.tick(Date.now());
    expect(packets[0].name).toBe("inventory_transaction");
    expect(packets[0].params.transaction.actions[0]).toMatchObject({ old_item: { count: 64 }, new_item: { network_id: 0 } });
    inventory.onSlot({ window_id: "inventory", slot: 0, item: empty() });
    inventory.tick(Date.now()); expect(packets).toHaveLength(1);
    inventory.onSlot({ window_id: "first", slot: 0, item: stack(100) });
    inventory.tick(Date.now()); expect(packets.at(-1)!.name).toBe("container_close");
  });

  it.each(["1.21.50", "1.21.130", "1.26.40", "1.26.51"])("keeps one-second full-inventory cycles with delayed, out-of-order %s replies and immediate refills", version => {
    const { sender, packets } = setup(version);
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "",
      autosell_enabled: true, autosell_interval_seconds: 1 }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(250); behavior.onTick();
    for (let cycle = 0; cycle < 60; cycle++) {
      expect(packets.filter(packet => packet.name === "command_request")).toHaveLength(cycle + 1);
      vi.advanceTimersByTime(100);
      const items = Array.from({ length: 36 }, (_, i) => stack(1000 + cycle * 36 + i));
      behavior.inventory.onContent({ window_id: "inventory", input: items });
      behavior.inventory.onOpen({ window_id: "first", window_type: "container" });
      behavior.inventory.onContent({ window_id: "first", input: Array.from({ length: 54 }, empty) });
      const start = packets.length;
      behavior.onTick();
      const requests = packets.slice(start).filter(packet => packet.name === "item_stack_request");
      expect(requests).toHaveLength(36);
      expect(requests.every(packet => packet.name === "item_stack_request")).toBe(true);
      const actions = requests.map(packet => packet.params.requests[0].actions[0]);
      expect(actions.map(action => action.source.slot)).toEqual(Array.from({ length: 36 }, (_, i) => i));
      expect(new Set(actions.map(action => action.destination.slot)).size).toBe(36);
      // No optimistic depletion while the server is still processing.
      expect(behavior.inventory.snapshot(() => "stone").slots.filter(slot => slot.slot >= 54)).toHaveLength(36);
      vi.advanceTimersByTime(250);
      for (const packet of requests.slice(1).reverse()) {
        const request = packet.params.requests[0], action = request.actions[0];
        ack(behavior.inventory, request.request_id, action.source.slot, action.destination.slot);
      }
      behavior.onTick();
      expect(behavior.inventory.busy).toBe(true);
      const first = requests[0].params.requests[0];
      ack(behavior.inventory, first.request_id, first.actions[0].source.slot, first.actions[0].destination.slot);
      behavior.inventory.onContent({ window_id: "inventory", input: items });
      behavior.onTick();
      expect(packets.at(-1)!.name).toBe("container_close");
      expect(behavior.inventory.busy).toBe(false);
      vi.advanceTimersByTime(649); behavior.onTick();
      expect(packets.filter(packet => packet.name === "command_request")).toHaveLength(cycle + 1);
      vi.advanceTimersByTime(1); behavior.onTick();
    }
    expect(packets.filter(packet => packet.name === "container_close")).toHaveLength(60);
    expect(vi.mocked(process.stdout.write).mock.calls.map(([line]) => String(line)).join("")).not.toMatch(/AutoSell/);
  });

  it.each([true, false])("reserves only available destinations and waits for the full batch with authoritative=%s", authoritative => {
    const { sender, inventory, packets } = setup(); sender.authoritativeInventory = authoritative;
    open(inventory, Array.from({ length: 36 }, (_, i) => stack(1000 + i)));
    inventory.tick(Date.now());
    expect(packets).toHaveLength(27);
    if (authoritative) {
      const requests = packets.map(packet => packet.params.requests[0]);
      expect(new Set(requests.map(request => request.actions[0].destination.slot)).size).toBe(27);
      for (const request of requests.slice(1)) ack(inventory, request.request_id, request.actions[0].source.slot, request.actions[0].destination.slot);
      inventory.tick(Date.now()); expect(inventory.busy).toBe(true);
      ack(inventory, requests[0].request_id, 0, 0);
    } else {
      for (let slot = 26; slot > 0; slot--) {
        inventory.onSlot({ window_id: "inventory", slot, item: empty() });
        inventory.onSlot({ window_id: "first", slot, item: stack(2000 + slot) });
      }
      inventory.tick(Date.now()); expect(inventory.busy).toBe(true);
      inventory.onSlot({ window_id: "inventory", slot: 0, item: empty() });
      inventory.onSlot({ window_id: "first", slot: 0, item: stack(2000) });
    }
    inventory.tick(Date.now());
    expect(packets).toHaveLength(28);
    expect(packets.at(-1)!.name).toBe("container_close");
    expect(inventory.snapshot(() => "stone").slots.map(slot => slot.slot)).toEqual(Array.from({ length: 9 }, (_, i) => i + 27));
  });

  it("ignores acknowledgements from an interrupted batch even when the next menu reuses its ID", () => {
    const { inventory, packets } = setup();
    open(inventory, [stack(99), stack(100)]); inventory.tick(Date.now());
    const oldRequests = packets.map(packet => packet.params.requests[0].request_id);
    inventory.interrupt();
    open(inventory, [stack(199), stack(200)]); inventory.tick(Date.now());
    for (const id of oldRequests) ack(inventory, id, 0, 0);
    inventory.tick(Date.now());
    expect(inventory.busy).toBe(true);
    expect(inventory.snapshot(() => "stone").slots.map(slot => slot.count)).toEqual([64, 64]);
    inventory.onResponse({ responses: [{ request_id: -3, status: "error" }] });
    inventory.tick(Date.now()); expect(inventory.busy).toBe(true);
    ack(inventory, -4, 1, 1); inventory.tick(Date.now());
    expect(inventory.busy).toBe(false);
  });

  it("keeps the join deadline bounded despite continuous pickups and retries selling", () => {
    const { sender, packets } = setup();
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", autosell_enabled: true, autosell_interval_seconds: 5 }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    // Deliver the second menu 450ms after its request, before the 500ms deadline.
    for (let i = 0; i < 109; i++) {
      behavior.inventory.onSlot({ window_id: "inventory", slot: i % 36, item: stack(1000 + i) });
      vi.advanceTimersByTime(50); behavior.onTick();
    }
    expect(packets.filter(p => p.name === "command_request")).toHaveLength(2);
    expect(vi.mocked(process.stdout.write).mock.calls.some(([line]) =>
      /AutoSell.*Timeout/.test(String(line)))).toBe(false);
    behavior.inventory.onOpen({ window_id: "first", window_type: "container" });
    behavior.inventory.onContent({ window_id: "first", input: Array.from({ length: 27 }, empty) });
    behavior.onTick();
    expect(packets.some(p => p.name === "item_stack_request")).toBe(true);
  });

  it("leaves foreign menus untouched and lets manual commands interrupt unacknowledged sells", () => {
    const { sender, inventory, packets } = setup();
    inventory.onOpen({ window_id: "first", window_type: "container" }); inventory.tick(Date.now());
    expect(packets).toHaveLength(0); expect(inventory.blocked).toBe(true);
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", autosell_enabled: true }, sender);
    behavior.markSpawned(); open(behavior.inventory); behavior.inventory.tick(Date.now());
    behavior.enqueueChat("/home farm"); behavior.onTick();
    expect(packets.slice(-2).map(p => p.name)).toEqual(["container_close", "command_request"]);
    expect(packets.at(-1)!.params.command).toBe("/home farm");
  });

  it("closes delayed sell replies after a manual command and preserves the homes menu", () => {
    const { sender, packets } = setup();
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", autosell_enabled: true, autosell_interval_seconds: 0.25 }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    behavior.enqueueChat("/homes"); behavior.onTick();
    const position = { x: 10, y: 70, z: 20 };
    behavior.inventory.onOpen({ window_id: "first", window_type: "container", coordinates: position });
    behavior.inventory.onBlockEntity({ coordinates: position, nbt: { value: { CustomName: { value: "Items verkaufen" } } } });
    expect(packets.at(-1)!.name).toBe("container_close");
    expect(behavior.inventory.blocked).toBe(false);
    behavior.inventory.onBlockEntity({ coordinates: position, nbt: { value: { CustomName: { value: "Homes" } } } });
    behavior.inventory.onOpen({ window_id: "first", window_type: "container", coordinates: position });
    const before = packets.filter(p => p.name === "container_close" || p.name === "item_stack_request" || p.name === "command_request").length;
    vi.advanceTimersByTime(5100); behavior.onTick();
    expect(behavior.inventory.blocked).toBe(true);
    expect(packets.filter(p => p.name === "container_close" || p.name === "item_stack_request" || p.name === "command_request")).toHaveLength(before);
    // Explicit /sell remains manual even inside the late-response guard.
    behavior.enqueueChat("/sell"); behavior.onTick();
    behavior.inventory.onBlockEntity({ coordinates: position, nbt: { value: { CustomName: { value: "Items verkaufen" } } } });
    behavior.inventory.onOpen({ window_id: "first", window_type: "container", coordinates: position });
    expect(packets.at(-1)!.name).toBe("command_request");
    expect(behavior.inventory.blocked).toBe(true);
  });

  it("accepts fresh sell replies again after the manual command pause", () => {
    const { sender, packets } = setup();
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", autosell_enabled: true, autosell_interval_seconds: 0.25 }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    behavior.enqueueChat("/tpa Steve"); behavior.onTick();
    vi.advanceTimersByTime(5000); behavior.onTick();
    expect(packets.filter(p => p.name === "command_request").map(p => p.params.command)).toEqual(["/sell", "/tpa Steve", "/sell"]);
    const position = { x: 10, y: 70, z: 20 };
    behavior.inventory.onBlockEntity({ coordinates: position, nbt: { value: { CustomName: { value: "Items verkaufen" } } } });
    behavior.inventory.onOpen({ window_id: "first", window_type: "container", coordinates: position });
    behavior.inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, (_, i) => i === 0 ? stack() : empty()) });
    behavior.inventory.onContent({ window_id: "first", input: Array.from({ length: 27 }, empty) });
    behavior.onTick();
    expect(packets.at(-1)!.name).toBe("item_stack_request");
  });

  it("recovers a named startup sell menu even when its title arrives after opening", () => {
    const { inventory, packets } = setup();
    inventory.onContent({ window_id: "inventory", input: Array.from({ length: 36 }, (_, i) => i === 0 ? stack() : empty()) });
    inventory.onOpen({ window_id: "first", window_type: "container", coordinates: { x: 10, y: 70, z: 20 } });
    inventory.onContent({ window_id: "first", input: Array.from({ length: 27 }, empty) });
    inventory.onBlockEntity({ coordinates: { x: 10, y: 70, z: 20 }, nbt: { value: { CustomName: { value: "§aItems verkaufen" } } } });
    inventory.tick(Date.now());
    expect(packets[0].name).toBe("item_stack_request");
  });

  it("does not take over a manually opened named sell GUI", () => {
    const { inventory, packets } = setup(); inventory.interrupt(true);
    const coordinates = { x: 10, y: 70, z: 20 };
    inventory.onBlockEntity({ coordinates, nbt: { value: { CustomName: { value: "Items verkaufen" } } } });
    inventory.onOpen({ window_id: "first", window_type: "container", coordinates });
    vi.advanceTimersByTime(10_000); inventory.tick(Date.now());
    expect(inventory.blocked).toBe(true); expect(packets).toHaveLength(0);
  });

  it("times out rejected or unconfirmed transfers without repeating a stale click", () => {
    const { inventory, packets } = setup(); open(inventory); inventory.tick(Date.now());
    vi.advanceTimersByTime(2000); inventory.tick(Date.now());
    expect(packets.map(p => p.name)).toEqual(["item_stack_request", "container_close"]);
    expect(inventory.busy).toBe(false);
    open(inventory); inventory.tick(Date.now());
    inventory.onResponse({ responses: [{ request_id: packets.at(-1)!.params.requests[0].request_id, status: "error" }] });
    inventory.tick(Date.now());
    expect(inventory.busy).toBe(false);
  });

  it("continues selling other stacks when a tool/non-sellable slot is rejected", () => {
    const { inventory, packets } = setup(); open(inventory, [stack(99), stack(101)]);
    inventory.tick(Date.now());
    inventory.onResponse({ responses: [{ request_id: -1, status: "error" }] });
    inventory.tick(Date.now());
    expect(packets[1].params.requests[0].actions[0].source.slot).toBe(1);
    ack(inventory, -2, 1, 1); inventory.tick(Date.now());
    expect(packets.at(-1)!.name).toBe("container_close");
  });

  it("checks held sneak for both supplied teleport success messages and again later", () => {
    const { sender, packets } = setup();
    const behavior = new BehaviorState({ host: "localhost", port: 19132, auth_type: "offline", username: "Bot", cache_dir: "", crouch_enabled: true }, sender);
    behavior.markSpawned(); vi.advanceTimersByTime(300); behavior.onTick();
    const check = vi.spyOn(behavior, "checkCrouch");
    vi.mocked(process.stdout.write).mockClear();
    for (const message of ["<HugoSMP> Du wurdest zu deinem Home Farm teleportiert!", "[HugoSMP] Steve hat deine Teleportations-Anfrage angenommen!"]) {
      behavior.onChat(null, message); behavior.onTick();
      expect(inputFlag(packets.at(-1)!.params, "stop_sneaking")).toBe(false);
      vi.advanceTimersByTime(50); behavior.onTick();
      expect(inputFlag(packets.at(-1)!.params, "sneak_down")).toBe(true);
      vi.advanceTimersByTime(2949); behavior.onTick();
      expect(check).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1); behavior.onTick();
      expect(check).toHaveBeenCalledTimes(1);
      expect(inputFlag(packets.at(-1)!.params, "start_sneaking")).toBe(true);
      check.mockClear();
    }
    expect(packets.every(packet => !inputFlag(packet.params, "stop_sneaking"))).toBe(true);
    expect(vi.mocked(process.stdout.write).mock.calls.map(([line]) => String(line)).join("")).not.toMatch(/behavior_log|"status"/);
  });
});
