import { it, expect } from "vitest";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import { MineflayerGateway } from "../../src/mineflayer-bot/gateway.js";
const require = createRequire(import.meta.url);
it("right click aims at outline-only blocks like a cobweb (vanilla crosshair), left click passes through", async () => {
  const registry = require("prismarine-registry")("26.1");
  const World = require("prismarine-world")(registry); const Chunk = require("prismarine-chunk")(registry);
  const w = new World(null); const world = w.sync;
  const chunk = new Chunk({ minY: -64, worldHeight: 384 });
  chunk.setBlockStateId(new Vec3(0, 65, 14), registry.blocksByName.cobweb.defaultState);
  await w.setColumn(0, -1, chunk);
  const bot: any = { entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0 }, world, on() {} };
  const g = new MineflayerGateway(bot);
  const hit = (g as any).cursorBlock(4.5, true); const miss = (g as any).cursorBlock(4.5, false);

  expect(hit?.name).toBe("cobweb"); expect(hit.face).toBe(3); expect(miss).toBeNull();
});
