import { expect, it } from "vitest";
import { repairWorldHeight } from "../../src/mineflayer-bot/worldHeight.js";

it("keeps the server's own dimension height", () => {
  const game = { dimension: "overworld", minY: -64, height: 384 };
  expect(repairWorldHeight(game, { dimensionsByName: { overworld: { minY: -64, height: 384 } } }, 0)).toBe(false);
  expect(game).toEqual({ dimension: "overworld", minY: -64, height: 384 });
});

it("uses the registry entry by id when Mineflayer could not name the dimension", () => {
  const game: { dimension?: string; minY?: number; height?: number } = { minY: 0, height: 256 };
  expect(repairWorldHeight(game, { dimensionsArray: [{ name: "overworld", minY: -128, height: 512 }] }, 0)).toBe(true);
  expect(game).toMatchObject({ minY: -128, height: 512 });
});

it("restores vanilla heights when the registry has no usable min_y/height (blocks below y=0 were missing)", () => {
  const overworld = { dimension: "overworld", minY: 0, height: 256 };
  expect(repairWorldHeight(overworld, { dimensionsByName: { overworld: {} } }, 0)).toBe(true);
  expect(overworld).toMatchObject({ minY: -64, height: 384 });
  const unknown: { dimension?: string; minY?: number; height?: number } = { minY: undefined, height: undefined };
  expect(repairWorldHeight(unknown, {}, 3)).toBe(true);
  expect(unknown).toMatchObject({ dimension: "overworld", minY: -64, height: 384 });
  const nether = { dimension: "the_nether", minY: undefined as number | undefined, height: undefined as number | undefined };
  repairWorldHeight(nether, {}, 1);
  expect(nether).toMatchObject({ minY: 0, height: 256 });
});
