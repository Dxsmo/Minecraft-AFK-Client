import type { Bot } from "mineflayer";

/**
 * Mineflayer only simulates the bot (gravity, water flow, knockback) and
 * sends movement after the server's position packet, and it stops sending
 * movement while `isAlive` is false. A respawn/world switch without those
 * follow-up packets leaves the bot frozen: water does not push it, hits do
 * not knock it back and it never stands "on ground". This watchdog notices a
 * stalled simulation and resumes it the way Mineflayer itself does after a
 * position packet (relative zero move: nothing changes, no teleport confirm).
 */
export function startPhysicsWatchdog(bot: Bot, log: (message: string) => void, clock = Date.now): () => void {
  let lastTick = clock(), lastPosition = 0, lastRespawn = 0, lastHealth = 0, resumedAt = 0;
  const client = bot._client as unknown as { on(event: string, cb: (...args: any[]) => void): void; emit(event: string, ...args: unknown[]): boolean; write(name: string, params: object): void; state: string };
  bot.on("physicsTick", () => { lastTick = clock(); });
  client.on("position", () => { lastPosition = clock(); });
  client.on("respawn", () => { lastRespawn = clock(); });
  client.on("update_health", () => { lastHealth = clock(); });

  const check = () => {
    const now = clock();
    const entity = bot.entity as (Bot["entity"] & { position?: { x: number } }) | undefined;
    if (!entity?.position || !Number.isFinite(entity.position.x) || client.state !== "play" || !bot.physicsEnabled) { lastTick = now; return; }
    if (!bot.blockAt(entity.position)) { lastTick = now; return; } // chunk not loaded yet: Mineflayer waits on purpose
    const alive = bot.health > 0;
    // A respawn packet marks the bot dead until a later health update; some
    // servers send none after a world switch, so movement is never sent again.
    const life = bot as unknown as { isAlive: boolean };
    if (alive && !life.isAlive && now - lastRespawn > 2000) life.isAlive = true;
    if (!alive || now - lastTick < 5000 || now - resumedAt < 30_000) return;
    resumedAt = now;
    const ago = (at: number) => (at ? `${((now - at) / 1000).toFixed(0)}s` : "nie");
    log(`Physik stand still (letzte Server-Position vor ${ago(lastPosition)}, Respawn vor ${ago(lastRespawn)}, Lebenspunkte-Update vor ${ago(lastHealth)}`
      + `${(bot as { vehicle?: unknown }).vehicle ? ", sitzt in einem Fahrzeug" : ""}); Wasserströmung und Rückstoß wieder aktiv`);
    // Run Mineflayer's own position handler with a relative zero move.
    const write = client.write;
    client.write = (name: string, params: object) => { if (name !== "teleport_confirm") write.call(client, name, params); };
    try {
      client.emit("position", { x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, teleportId: 0,
        flags: { x: true, y: true, z: true, yaw: true, pitch: true, dx: true, dy: true, dz: true, yawDelta: true } });
    } finally { client.write = write; }
  };
  const timer = setInterval(check, 1000);
  return () => clearInterval(timer);
}
