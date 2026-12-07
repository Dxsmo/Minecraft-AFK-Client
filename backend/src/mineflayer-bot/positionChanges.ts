import type { Bot } from "mineflayer";

/** Proxies can repeat the same position many times per second. Only an
 * actual position change or the first position in a new world resets tasks. */
export function onPositionChange(bot: Bot, changed: () => void): void {
  let previous: Bot["entity"]["position"] | undefined;
  const reset = () => { previous = undefined; };
  bot.on("login", reset);
  bot.on("respawn", reset);
  bot.on("death", reset);
  bot.on("forcedMove", () => {
    const position = bot.entity?.position;
    if (!position) return;
    // Allow tiny floating-point differences in otherwise identical packets.
    const repeated = previous && position.distanceTo(previous) <= 0.01;
    previous = position.clone();
    if (!repeated) changed();
  });
}
