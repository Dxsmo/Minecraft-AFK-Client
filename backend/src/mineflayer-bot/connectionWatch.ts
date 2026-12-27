import type { Bot } from "mineflayer";

const CHECK_MS = 5_000;
const SILENCE_MS = 60_000;
/** A check that comes this much too late means that the whole process stood still. */
const STALL_MS = 10_000;

/**
 * Ends a dead connection. minecraft-protocol only counts keep-alive packets: a
 * server that is slow with those but still sends everything else was given up,
 * and after a pause of the host its timer ran before the data that had arrived
 * in the meantime was read. Like the real game, any received data counts here.
 */
export function startConnectionWatch(bot: Bot, lost: (reason: string) => void, warn: (message: string) => void, clock = Date.now): () => void {
  const client = bot._client as unknown as { socket?: { bytesRead: number }; on(event: string, listener: () => void): void };
  let bytes = 0, checkedAt = clock(), receivedAt = checkedAt, handledAt = checkedAt;
  client.on("packet", () => { handledAt = clock(); });
  const timer = setInterval(() => {
    const now = clock(), stalled = now - checkedAt - CHECK_MS;
    checkedAt = now;
    if (stalled >= STALL_MS) {
      // Nothing could be received while standing still, so that time is no silence.
      receivedAt += stalled; handledAt += stalled;
      warn(`The Raspberry Pi was overloaded: this account stood still for ${Math.round(stalled / 1000)} seconds`);
    }
    if (!client.socket) { receivedAt = handledAt = now; return; } // still signing in
    if (client.socket.bytesRead !== bytes) { bytes = client.socket.bytesRead; receivedAt = now; }
    if (receivedAt - handledAt >= SILENCE_MS) lost("Connection timed out: data arrives, but the bot no longer processes it");
    else if (now - receivedAt >= SILENCE_MS) lost("Connection timed out: the server sent nothing for 60 seconds");
  }, CHECK_MS);
  return () => clearInterval(timer);
}
