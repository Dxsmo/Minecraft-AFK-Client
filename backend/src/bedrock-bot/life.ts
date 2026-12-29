/** Until the server revived the player by itself. */
const RESPAWN_AFTER_MS = 2000;

/** Notices the bot's own death and presses "Respawn", like the Java client does. */
export class BedrockLife {
  static readonly PACKETS = ["update_attributes", "set_health", "death_info"] as const;
  private dead = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly onDeath: (reason?: string) => void, private readonly respawn: () => void) {}

  onPacket(name: string, packet: unknown, ownId: bigint | null): void {
    const p = packet as { runtime_entity_id?: unknown; attributes?: Array<{ name?: string; current?: number }>; health?: number; cause?: string; messages?: string[] };
    if (name === "death_info") {
      // Usually a translation key ("death.attack.mob"); only real text helps.
      const text = [p.cause, ...(p.messages ?? [])].find(entry => entry && /\s/.test(entry))?.replace(/§./g, "");
      this.dead = true;
      this.onDeath(text);
      this.schedule();
      return;
    }
    if (name === "update_attributes" && (ownId === null || String(p.runtime_entity_id) !== String(ownId))) return;
    const health = name === "set_health" ? p.health : p.attributes?.find(entry => entry.name === "minecraft:health")?.current;
    if (typeof health !== "number") return;
    if (health > 0) { this.dead = false; this.dispose(); return; }
    if (this.dead) return;
    this.dead = true;
    this.onDeath();
    this.schedule();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.dispose();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.dead) return;
      try { this.respawn(); } catch { /* The connection is closing. */ }
      this.schedule();
    }, RESPAWN_AFTER_MS);
    this.timer.unref?.();
  }
}
