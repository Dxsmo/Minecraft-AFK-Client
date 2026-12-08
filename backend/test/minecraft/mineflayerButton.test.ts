import { describe, expect, it, vi } from "vitest";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { MineflayerGateway } from "../../src/mineflayer-bot/gateway.js";

/** Bot at the origin looking north (-Z): yaw 0, pitch 0. */
function fakeBot(entities: Record<string, unknown>, block: unknown) {
  const self = { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0 };
  return {
    entity: self, entities: { 1: self, ...entities }, currentWindow: null, usingHeldItem: false, _client: { state: "play", write: vi.fn() },
    digTime: vi.fn(() => 50), blockAt: vi.fn(() => null),
    world: { raycast: vi.fn(() => block) }, look: vi.fn(async () => {}), canDigBlock: vi.fn(() => true),
    attack: vi.fn(), dig: vi.fn(async () => {}), swingArm: vi.fn(), activateBlock: vi.fn(async () => {}), activateItem: vi.fn(),
    setControlState: vi.fn(), stopDigging: vi.fn(), deactivateItem: vi.fn(),
  };
}
const mob = (type: string, z: number) => ({ type, position: new Vec3(0.5, 64, z), width: 0.6, height: 1.8 });
// Stone block two blocks north, hit on its south face.
const stone = () => ({ name: "stone", position: new Vec3(0, 65, -3), face: 3, intersect: new Vec3(0.4, 65.6, -2) });

describe("Mineflayer held mouse button", () => {
  it("left click mines the looked-at block instead of swinging at items, XP orbs, arrows or holograms", async () => {
    const bot = fakeBot({ 2: mob("other", -1), 3: mob("projectile", -1.2), 4: mob("living", -1.4) }, stone());
    const gateway = new MineflayerGateway(bot as unknown as Bot);
    await gateway.held({ auto_button: "left" });
    await gateway.tickButton(1000);
    expect(bot.attack).not.toHaveBeenCalled();
    // Real looked-at face (south, 3), increasing sequence, no head turn.
    expect(bot._client.write.mock.calls).toEqual([
      ["block_dig", { status: 0, location: new Vec3(0, 65, -3), face: 3, sequence: 1 }],
      ["block_dig", { status: 2, location: new Vec3(0, 65, -3), face: 3, sequence: 2 }],
    ]);
    expect(bot.look).not.toHaveBeenCalled(); expect(bot.dig).not.toHaveBeenCalled();
  });

  it("left click attacks a living mob in front of the block", async () => {
    const bot = fakeBot({ 2: mob("hostile", -1.5) }, stone());
    const gateway = new MineflayerGateway(bot as unknown as Bot);
    await gateway.held({ auto_button: "left" });
    await gateway.tickButton(1000);
    expect(bot.attack).toHaveBeenCalledExactlyOnceWith(bot.entities[2]); expect(bot.dig).not.toHaveBeenCalled();
  });

  it("right click places on the face the bot looks at, with the real hit point", async () => {
    const bot = fakeBot({}, stone());
    const gateway = new MineflayerGateway(bot as unknown as Bot);
    await gateway.held({ auto_button: "right" });
    await gateway.tickButton(1000);
    const [, face, cursor] = bot.activateBlock.mock.calls[0] as unknown as [unknown, Vec3, Vec3];
    expect(face).toEqual(new Vec3(0, 0, 1));
    expect(cursor.x).toBeCloseTo(0.4); expect(cursor.y).toBeCloseTo(0.6); expect(cursor.z).toBeCloseTo(1);
  });

  it("places on the looked-at face without turning the head (26.1 packet)", async () => {
    const write = vi.fn();
    const bot = Object.assign(fakeBot({}, stone()), { supportFeature: (name: string) => name === "blockPlaceHasInsideBlock", _client: { state: "play", write } });
    const gateway = new MineflayerGateway(bot as unknown as Bot);
    await gateway.held({ auto_button: "right" });
    await gateway.tickButton(1000);
    expect(bot.look).not.toHaveBeenCalled(); expect(bot.activateBlock).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith("block_place", expect.objectContaining({ location: new Vec3(0, 65, -3), direction: 3, hand: 0, insideBlock: false }));
    expect(write.mock.calls[0][1].cursorZ).toBeCloseTo(1);
  });

  it("opens the nearest spawner that is not of another type, or the one being retried", async () => {
    const a = { name: "spawner", position: new Vec3(1, 64, 0) }, b = { name: "spawner", position: new Vec3(3, 64, 0) };
    const bot = Object.assign(fakeBot({}, null), {
      findBlocks: vi.fn(() => [a.position, b.position]), blockAt: vi.fn((p: Vec3) => [a, b].find(x => x.position.equals(p)) ?? null),
      lookAt: vi.fn(async () => {}),
    });
    const gateway = new MineflayerGateway(bot as unknown as Bot);
    expect(await gateway.openSpawner(false)).toBe("1,64,0");
    expect(await gateway.openSpawner(false, new Set(["1,64,0"]))).toBe("3,64,0");
    expect(await gateway.openSpawner(false, new Set(["1,64,0"]), "1,64,0")).toBe("1,64,0");
    expect(await gateway.openSpawner(false, new Set(["1,64,0", "3,64,0"]))).toBeNull();
    expect(bot.activateBlock).toHaveBeenCalledTimes(3);
  });
});
