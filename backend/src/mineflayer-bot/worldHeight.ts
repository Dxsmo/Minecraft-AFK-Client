/**
 * Mineflayer takes the world's minimum Y and height from the dimension_type
 * registry. When that lookup fails it silently assumes 0..256, so every block
 * below y=0 is missing: the bot sees nothing in front of it at y -52, never
 * stands on ground, and a held click only swings the arm. Vanilla dimensions
 * are well known; use them whenever the server's data was not usable.
 */
type Game = { dimension?: string; minY?: number; height?: number };
type Registry = { dimensionsByName?: Record<string, { minY?: number; height?: number }>; dimensionsArray?: Array<{ name?: string; minY?: number; height?: number }> };

const usable = (d?: { minY?: number; height?: number }) =>
  !!d && Number.isFinite(d.minY) && Number.isFinite(d.height) && (d.height as number) > 0;

export function repairWorldHeight(game: Game, registry: Registry, dimensionId?: unknown): boolean {
  const byId = typeof dimensionId === "number" ? registry.dimensionsArray?.[dimensionId] : undefined;
  const name = String(game.dimension ?? byId?.name ?? "").replace(/^minecraft:/, "");
  const known = registry.dimensionsByName?.[name] ?? byId;
  if (usable(known)) {
    if (game.minY === known!.minY && game.height === known!.height) return false;
    game.minY = known!.minY; game.height = known!.height;
    return true;
  }
  const fallback = /nether|the_end|^end$/.test(name) ? { minY: 0, height: 256 } : { minY: -64, height: 384 };
  if (game.minY === fallback.minY && game.height === fallback.height) return false;
  game.minY = fallback.minY; game.height = fallback.height;
  if (!game.dimension) game.dimension = name || "overworld";
  return true;
}
