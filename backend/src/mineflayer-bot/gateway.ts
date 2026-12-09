import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Window } from "prismarine-windows";
import { simplify } from "prismarine-nbt";
import type { BehaviorConfig, GameGateway, GameInventory, GameSlot } from "../minecraft/behaviors.js";
import { tooltipText } from "../minecraft/sellMultipliers.js";

/** Modern menu titles, names and lore use NBT text components; older
 * versions send plain strings or JSON components. Decode before matching. */
function text(value: unknown): string {
  if (value && typeof value === "object" && "type" in value && "value" in value) {
    try { return tooltipText(simplify(value as Parameters<typeof simplify>[0])); } catch { /* Plain component below. */ }
  }
  return tooltipText(value);
}

/** Face vectors by protocol face id: bottom, top, north, south, west, east. */
/** Blocks without collision that the crosshair still targets (not air or fluids). */
const OUTLINE_ONLY = (name: string) => !/^(air|cave_air|void_air|water|lava|bubble_column|light|structure_void|moving_piston)$/.test(name);
const FACES = [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1), new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)];
/** minecraft-data entity categories that a left click should hit. */
const ATTACKABLE = new Set(["hostile", "mob", "animal", "passive", "ambient", "water_creature"]);
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Distance along the ray to an axis-aligned box, or null when missed. */
function rayBox(origin: Vec3, dir: Vec3, min: Vec3, max: Vec3): number | null {
  let near = 0, far = Infinity;
  for (const axis of ["x", "y", "z"] as const) {
    if (Math.abs(dir[axis]) < 1e-9) { if (origin[axis] < min[axis] || origin[axis] > max[axis]) return null; continue; }
    const a = (min[axis] - origin[axis]) / dir[axis], b = (max[axis] - origin[axis]) / dir[axis];
    near = Math.max(near, Math.min(a, b)); far = Math.min(far, Math.max(a, b));
    if (near > far) return null;
  }
  return near;
}

/** Window numbers are reused by servers. Pair them with the actual window
 * instance so a delayed task can never click a replacement menu. */
export class MineflayerGateway implements GameGateway {
  private windows = new WeakMap<Window, string>();
  private generation = 0;
  private cfg: BehaviorConfig = {};
  private buttonBusy = false;
  private nextButton = 0;
  private digSequence = 0;
  private cancelDig: (() => void) | null = null;

  constructor(private bot: Bot) {}

  private identity(window: Window): string {
    let id = this.windows.get(window);
    if (!id) { id = `${window.id}:${++this.generation}`; this.windows.set(window, id); }
    return id;
  }

  /** Identity of a window as inventory() reports it. */
  menuIdOf(window: Window): string { return this.identity(window); }

  async inventory(): Promise<GameInventory> {
    const window = this.bot.currentWindow ?? this.bot.inventory;
    if (!window) throw new Error("Inventar wird noch synchronisiert");
    const container = !!this.bot.currentWindow;
    const slots: GameSlot[] = [];
    window.slots.forEach((item, slot) => {
      if (!item || item.count <= 0) return;
      const lore = item.customLore;
      slots.push({ slot, itemId: `minecraft:${item.name}`, count: item.count,
        displayName: text(item.customName) || item.displayName,
        tooltipLines: (Array.isArray(lore) ? lore : lore ? [lore] : []).map(text) });
    });
    return { menuId: this.identity(window), title: text(window.title),
      containerSlots: container ? Array.from({ length: window.inventoryStart }, (_, i) => i) : [],
      playerSlots: Array.from({ length: window.inventoryEnd - window.inventoryStart }, (_, i) => window.inventoryStart + i), slots };
  }

  private menu(id: string): Window {
    const window = this.bot.currentWindow;
    if (!window || this.identity(window) !== id) throw new Error("Menü wurde inzwischen geschlossen oder ersetzt");
    return window;
  }

  async click(id: string, slot: number, action: "transfer" | "drop" | "left"): Promise<void> {
    const window = this.menu(id);
    if (!Number.isInteger(slot) || slot < 0 || slot >= window.slots.length) throw new Error("Ungültiger Inventarplatz");
    await this.bot.clickWindow(slot, action === "drop" ? 1 : 0, action === "transfer" ? 1 : action === "drop" ? 4 : 0);
  }

  async transferAll(id: string): Promise<void> {
    const window = this.menu(id);
    const slots = Array.from({ length: window.inventoryEnd - window.inventoryStart }, (_, i) => window.inventoryStart + i)
      .filter(slot => (window.slots[slot]?.count ?? 0) > 0);
    // Dispatch the whole inventory before awaiting acknowledgments. Waiting
    // per stack adds a scheduler tick and a round trip to every sale. Keep
    // Mineflayer's normal packet/state handling, including legacy transactions.
    const results = await Promise.allSettled(slots.map(slot => this.click(id, slot, "transfer")));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  async close(id: string): Promise<void> { this.bot.closeWindow(this.menu(id)); }
  async chat(text: string): Promise<void> { this.bot.chat(text); }

  async held(config: BehaviorConfig): Promise<void> {
    const previous = this.cfg.auto_button;
    this.cfg = { ...config };
    this.bot.setControlState("sneak", !!config.crouch_enabled);
    if (previous !== config.auto_button) { this.cancelDig?.(); this.bot.stopDigging(); if (this.bot.usingHeldItem) this.bot.deactivateItem(); }
    this.nextButton = 0;
  }

  async sneak(): Promise<void> {
    if (!this.cfg.crouch_enabled || !this.bot.entity || this.bot._client.state !== "play") return;
    this.bot.setControlState("sneak", true);
    // setControlState suppresses unchanged values. Reassert only the start
    // packet, never briefly release sneak during a check or teleport.
    if (this.bot.supportFeature("newPlayerInputPacket")) {
      this.bot._client.write("player_input", { inputs: { shift: true } });
    } else {
      this.bot._client.write("entity_action", { entityId: this.bot.entity.id,
        actionId: (this.bot.supportFeature as (feature: string) => boolean)("entityActionUsesStringMapper") ? "start_sneaking" : 0, jumpBoost: 0 });
    }
  }

  async openSpawner(releaseSneak: boolean, skip?: ReadonlySet<string>, prefer?: string): Promise<string | null> {
    const key = (p: Vec3) => `${p.x},${p.y},${p.z}`;
    // Nearest first; spawners of another type (skip) are passed over. Reach
    // as the server checks it: eye to the block box (allowed < 5.5).
    const eye = this.bot.entity.position.offset(0, (this.bot.entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);
    const reach = (p: Vec3) => Math.hypot(...(["x", "y", "z"] as const).map(axis => Math.max(p[axis] - eye[axis], 0, eye[axis] - p[axis] - 1)));
    const positions = this.bot.findBlocks({ matching: b => /^(?:mob_)?spawner$/.test(b.name), maxDistance: 7, count: 64 })
      .filter(p => reach(p) <= 5);
    const position = positions.find(p => key(p) === prefer) ?? positions.find(p => !skip?.has(key(p)));
    const block = position ? this.bot.blockAt(position) : null;
    if (!block) return null;
    // Held sneak stays on by default. Only when a sneaking click was ignored
    // is it lifted for this single click and reasserted right after it.
    const release = releaseSneak && !!this.cfg.crouch_enabled;
    if (release) this.bot.setControlState("sneak", false);
    try { await this.bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true); await this.bot.activateBlock(block); }
    finally { if (release) await this.sneak(); }
    return key(block.position);
  }

  /** Vanilla-like repeat intervals; no overlapping digs/use operations and no
   * background clicks into an automation or manually opened container. */
  async tickButton(now = Date.now(), throughMenu = false): Promise<void> {
    if (!this.cfg.auto_button || this.cfg.auto_button === "off" || now < this.nextButton) return;
    if (this.buttonBusy) return;
    if ((this.bot.currentWindow && !throughMenu) || !this.bot.entity || this.bot._client.state !== "play") return;
    this.nextButton = now + 250;
    this.buttonBusy = true;
    try {
      // The ray result carries the looked-at face and hit point. Using them
      // (instead of Mineflayer's default top face) is what makes placing and
      // breaking work on the block the bot is actually looking at.
      // Like the vanilla crosshair (left and right): cobwebs, grass, flowers count.
      const block = this.cursorBlock(4.5, true);
      const face = block ? FACES[block.face ?? 1] ?? FACES[1] : null;
      if (this.cfg.auto_button === "right") {
        if (block && face) {
          const hit = block.intersect ? block.intersect.minus(block.position) : new Vec3(0.5, 0.5, 0.5);
          const cursor = new Vec3(clamp01(hit.x), clamp01(hit.y), clamp01(hit.z));
          await this.placeOn(block, block.face ?? 1, face, cursor);
        } else if (!this.bot.usingHeldItem) this.bot.activateItem();
      } else {
        const entity = this.attackTarget(block);
        if (entity) { this.bot.attack(entity); this.nextButton = now + 625; }
        // "ignore": the bot never turns its head; it mines exactly the block
        // it already looks at (a held click must not change the view).
        else if (block && face && this.bot.canDigBlock(block)) {
          // An unbreakable block (infinite dig time) is retried after a pause.
          try { await this.digLooked(block, block.face ?? 1); } catch { this.nextButton = Date.now() + 1000; }
        } else this.bot.swingArm("right");
      }
    } finally { this.buttonBusy = false; }
  }

  /** Vanilla-like held left click on the looked-at face: start, swing,
   * finish after the dig time, with the real face and increasing sequence
   * numbers. Mineflayer's dig either turns the head or always reports the
   * top face, which servers reject for a block at eye level. Returns false
   * when the dig was cancelled (abort sent). */
  private async digLooked(block: { position: Vec3; name: string }, face: number): Promise<boolean> {
    const bot = this.bot;
    const ms = bot.digTime(block as never);
    if (!Number.isFinite(ms)) throw new Error(`Abbauzeit für ${block.name} ist unendlich`);
    const location = block.position.clone();
    const send = (status: number) => bot._client.write("block_dig", { status, location, face, sequence: ++this.digSequence });
    send(0); bot.swingArm("right");
    const swing = setInterval(() => bot.swingArm("right"), 350);
    try {
      const finished = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(true), ms);
        this.cancelDig = () => { clearTimeout(timer); resolve(false); };
      });
      send(finished ? 2 : 1);
      return finished;
    } finally { clearInterval(swing); this.cancelDig = null; }
  }

  /** A held right click on the looked-at face without turning the head.
   * (Mineflayer's activateBlock always turns to the block centre first.) */
  private async placeOn(block: { position: Vec3 }, direction: number, face: Vec3, cursor: Vec3): Promise<void> {
    const bot = this.bot as Bot & { supportFeature(name: string): boolean };
    if (!bot.supportFeature?.("blockPlaceHasInsideBlock")) {
      await this.faceInstantly(block.position.offset(0.5, 0.5, 0.5));
      await this.bot.activateBlock(block as never, face, cursor);
      return;
    }
    bot._client.write("block_place", { location: block.position, direction, hand: 0, cursorX: cursor.x, cursorY: cursor.y, cursorZ: cursor.z,
      insideBlock: false, sequence: 0, worldBorderHit: false });
    bot.swingArm("right");
  }

  private async faceInstantly(point: Vec3): Promise<void> {
    const entity = this.bot.entity;
    const delta = point.minus(entity.position.offset(0, (entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0));
    await this.bot.look(Math.atan2(-delta.x, -delta.z), Math.atan2(delta.y, Math.sqrt(delta.x * delta.x + delta.z * delta.z)), true);
  }

  /** The block under the crosshair, with the hit face and point.
   * Mineflayer's blockAtCursor returns null whenever pitch or yaw is exactly 0
   * (a bot looking straight ahead) and casts from head height instead of eye
   * height, so held clicks only swung the arm. */
  private cursorBlock(maxDistance: number, outlines = false): (NonNullable<ReturnType<Bot["blockAt"]>> & { face?: number; intersect?: Vec3 }) | null {
    const entity = this.bot.entity;
    const eye = entity.position.offset(0, (entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);
    const dir = new Vec3(-Math.sin(entity.yaw) * Math.cos(entity.pitch), Math.sin(entity.pitch), -Math.cos(entity.yaw) * Math.cos(entity.pitch)).normalize();
    type Hit = NonNullable<ReturnType<Bot["blockAt"]>> & { face?: number; intersect?: Vec3 };
    if (!outlines) return this.bot.world.raycast(eye, dir, maxDistance) as Hit | null;
    // Vanilla aims at outline shapes: a cobweb, grass or a flower is clicked
    // although it has no collision box (placing then goes against its face).
    return this.bot.world.raycast(eye, dir, maxDistance, ((block: Hit & { shapes?: number[][] }, iter: { intersect(shapes: number[][], at: Vec3): { face: number; pos: Vec3 } | null }) => {
      const shapes = block.shapes?.length ? block.shapes : OUTLINE_ONLY(block.name) ? [[0, 0, 0, 1, 1, 1]] : [];
      const hit = shapes.length ? iter.intersect(shapes, block.position) : null;
      if (!hit) return false;
      block.face = hit.face; block.intersect = hit.pos;
      return true;
    }) as never) as Hit | null;
  }

  /** Only living mobs. Mineflayer's own entityAtCursor also returns dropped
   * items, XP orbs, arrows, holograms/displays and armor stands: hitting those
   * only swings the arm (and attacking items/arrows gets a player kicked). */
  private attackTarget(block: { intersect?: Vec3 } | null) {
    const entity = this.bot.entity;
    const eye = entity.position.offset(0, (entity as { eyeHeight?: number }).eyeHeight ?? 1.62, 0);
    const reach = Math.min(3, block?.intersect ? block.intersect.distanceTo(eye) : 3);
    const dir = new Vec3(-Math.sin(entity.yaw) * Math.cos(entity.pitch), Math.sin(entity.pitch), -Math.cos(entity.yaw) * Math.cos(entity.pitch)).normalize();
    let best: { target: Bot["entity"]; distance: number } | null = null;
    for (const target of Object.values(this.bot.entities)) {
      if (target === entity || !ATTACKABLE.has(String(target.type)) || target.position.distanceTo(entity.position) > 6) continue;
      const w = (target.width ?? 0.6) / 2, h = target.height ?? 1.8;
      const distance = rayBox(eye, dir, target.position.offset(-w, 0, -w), target.position.offset(w, h, w));
      if (distance !== null && distance <= reach && (!best || distance < best.distance)) best = { target, distance };
    }
    return best?.target ?? null;
  }

  transition(): void { this.cancelDig?.(); this.bot.stopDigging?.(); this.nextButton = 0; }
  suspendButton(): void {
    this.cancelDig?.();
    if (this.bot.targetDigBlock) this.bot.stopDigging();
    if (this.bot.usingHeldItem) this.bot.deactivateItem();
  }
  dispose(): void { this.cfg = {}; this.cancelDig?.(); this.bot.stopDigging?.(); }
}
