import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeathWatcher, isDeathMessage } from "../../src/minecraft/deaths.js";
import { BedrockLife } from "../../src/bedrock-bot/life.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("death messages", () => {
  it.each([
    "[HugoSMP] Du bist aus der Welt gefallen.", "[HugoSMP] Du wurdest von Alex getötet.", "Du wurdest von einem Skelett erschossen.", "<HugoSMP> Du bist ertrunken",
    "[HugoSMP] Du bist verbrannt.", "[HugoSMP] Du wurdest von einem Creeper in die Luft gesprengt.", "[HugoSMP] Du bist aus großer Höhe gestürzt.", "[HugoSMP] Du bist verhungert.",
    "[HugoSMP] Du hast versucht, in Lava zu schwimmen.", "[HugoSMP] Du hast dich selbst in die Luft gesprengt.", "[HugoSMP] Du wurdest vom Blitz getroffen.",
    "[HugoSMP] Du bist erstickt.", "[HugoSMP] Du bist gestorben.", "[HugoSMP] DU WURDEST VON ALEX GETÖTET", "You were slain by Alex",
  ])("recognizes %s", line => expect(isDeathMessage(line)).toBe(true));

  it.each([
    "[HugoSMP] Du hast Alex getötet.", "[HugoSMP] Du wurdest zu deinem Home Lava teleportiert!", "[HugoSMP] Alex wurde von Weit getötet.", "[HugoSMP] Du hast Items für $10.250 verkauft.",
    "[HugoSMP] Dein Kontostand: $5", "Du bist noch nicht auf unserem Discord verifiziert.", "[HugoSMP] +$57 (Basis: $30)", "Du wurdest auf einen anderen Server verschoben.",
  ])("ignores %s", line => expect(isDeathMessage(line)).toBe(false));

  function watcher() { const died = vi.fn(); return { died, watch: new DeathWatcher(died) }; }

  it("reports one death once, whichever of bot and server is first", () => {
    for (const order of ["bot", "server"]) {
      const { died, watch } = watcher();
      if (order === "bot") watch.died();
      watch.line("[HugoSMP] Du wurdest von Alex getötet.");
      if (order === "server") watch.died();
      watch.died("Desmo was slain by Alex"); vi.advanceTimersByTime(10_000);
      expect(died).toHaveBeenCalledExactlyOnceWith("Du wurdest von Alex getötet.");
      watch.died(); vi.advanceTimersByTime(2000);
      expect(died).toHaveBeenCalledTimes(2);
    }
  });

  it("takes wording nobody thought of when the bot really died", () => {
    for (const before of [true, false]) {
      const { died, watch } = watcher();
      if (before) watch.line("[HugoSMP] Du warst zu langsam für den Enderdrachen.");
      watch.died();
      if (!before) watch.line("[HugoSMP] Du warst zu langsam für den Enderdrachen.");
      watch.line("[HugoSMP] Du wurdest zu deinem Home base teleportiert!"); watch.line("[HugoSMP] Du hast $100 verloren.");
      vi.advanceTimersByTime(2000);
      expect(died).toHaveBeenCalledExactlyOnceWith("Du warst zu langsam für den Enderdrachen.");
    }
  });

  it("falls back to the game's own text and never reports without a death", () => {
    const { died, watch } = watcher();
    watch.line("[HugoSMP] Du bist jetzt im Wasser."); vi.advanceTimersByTime(60_000);
    expect(died).not.toHaveBeenCalled();
    watch.died(); watch.died("Desmo starved to death"); vi.advanceTimersByTime(2000);
    expect(died).toHaveBeenCalledExactlyOnceWith("Desmo starved to death");
    vi.advanceTimersByTime(5000); watch.died(); vi.advanceTimersByTime(2000);
    expect(died).toHaveBeenLastCalledWith("Died");
  });
});

it("notices a Bedrock death from the own health only, once, and respawns until alive", () => {
  const died = vi.fn(), respawn = vi.fn(), life = new BedrockLife(died, respawn);
  const health = (current: number, id = 7n) => life.onPacket("update_attributes", { runtime_entity_id: id, attributes: [{ name: "minecraft:movement", current: 0 }, { name: "minecraft:health", current }] }, 7n);
  health(20); health(0, 9n); life.onPacket("update_attributes", { runtime_entity_id: 7n, attributes: [{ name: "minecraft:movement", current: 0 }] }, 7n);
  expect(died).not.toHaveBeenCalled();
  health(0); health(0); life.onPacket("set_health", { health: 0 }, 7n);
  expect(died).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1999); expect(respawn).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1); expect(respawn).toHaveBeenCalledTimes(1);
  health(20); vi.advanceTimersByTime(60_000); expect(respawn).toHaveBeenCalledTimes(1);
  // Revived by the server itself: no respawn is asked for.
  health(0); vi.advanceTimersByTime(500); health(20); vi.advanceTimersByTime(60_000);
  expect(died).toHaveBeenCalledTimes(2); expect(respawn).toHaveBeenCalledTimes(1);
});
