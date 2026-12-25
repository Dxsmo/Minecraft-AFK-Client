import { prisma } from "../database/prisma.js";
import type { ConsoleLogType, Prisma } from "@prisma/client";
import { createBufferedWriter } from "./bufferedWriter.js";

export const MAX_LOGS_PER_ACCOUNT = 20_000;
export const CONSOLE_HISTORY_PAGE_SIZE = 2000;

/** Finding the oldest line to keep walks over all 20,000, so do it once per this many new lines. */
const PRUNE_EVERY = 1000;
/** Live viewers get every line through their socket at once; the SD card gets one write per second. */
const WRITE_DELAY_MS = 1000;
const sincePrune = new Map<string, number>();

const writer = createBufferedWriter<Prisma.ConsoleLogCreateManyInput>(async rows => {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.minecraftAccountId, (counts.get(row.minecraftAccountId) ?? 0) + 1);
  // The first write after a start always prunes.
  const due = [...counts].filter(([id, count]) => (sincePrune.get(id) ?? PRUNE_EVERY) + count >= PRUNE_EVERY).map(([id]) => id);
  await prisma.$transaction([
    prisma.consoleLog.createMany({ data: rows }),
    ...due.map(accountId => prisma.$executeRaw`
      DELETE FROM "ConsoleLog"
      WHERE "minecraftAccountId" = ${accountId}
        AND ("createdAt", "id") < (
          SELECT "createdAt", "id" FROM "ConsoleLog"
          WHERE "minecraftAccountId" = ${accountId}
          ORDER BY "createdAt" DESC, "id" DESC
          LIMIT 1 OFFSET ${MAX_LOGS_PER_ACCOUNT - 1}
        )
    `),
  ]);
  for (const [id, count] of counts) sincePrune.set(id, due.includes(id) ? 0 : (sincePrune.get(id) ?? 0) + count);
}, 500, WRITE_DELAY_MS);

export const flushConsoleLogs = () => writer.flush();

/**
 * Persists a console line for a Minecraft account and prunes old entries so
 * the SQLite database doesn't grow unbounded on a long-running Raspberry Pi.
 */
export async function persistConsoleLog(
  minecraftAccountId: string,
  type: ConsoleLogType,
  message: string,
  createdAt = new Date(),
  id?: string,
): Promise<void> {
  // Timestamp the event now, not when its batch eventually reaches SQLite.
  await writer.enqueue({ ...(id ? { id } : {}), minecraftAccountId, type, message, createdAt });
}

export async function getConsoleLogs(minecraftAccountId: string, limit = CONSOLE_HISTORY_PAGE_SIZE, before?: string) {
  await writer.flush(); // Include lines still waiting for the next write.
  const take = Number.isFinite(limit)
    ? Math.max(1, Math.min(CONSOLE_HISTORY_PAGE_SIZE, Math.floor(limit)))
    : CONSOLE_HISTORY_PAGE_SIZE;
  const cursor = before ? await prisma.consoleLog.findFirst({
    where: { id: before, minecraftAccountId },
    select: { id: true, createdAt: true },
  }) : null;
  if (before && !cursor) return [];
  return prisma.consoleLog.findMany({
    where: {
      minecraftAccountId,
      ...(cursor ? { OR: [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
  }).then((logs) => logs.reverse());
}
