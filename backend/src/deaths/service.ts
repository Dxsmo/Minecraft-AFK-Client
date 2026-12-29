import { prisma } from "../database/prisma.js";
import { dashboardAccounts } from "../accounts/visibility.js";
import type { SessionContext } from "../auth/session.js";

const KEEP_MS = 30 * 86_400_000;

/** The newest unread death of an account; `count` includes the earlier unread ones. */
export interface UnreadDeath { accountId: string; name: string; message: string; at: string; count: number }

const listeners = new Set<() => void>();
/** Somebody died, or opened a notification: every open page asks for its own list again. */
export function onDeathsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const changed = () => { for (const listener of listeners) listener(); };

export async function recordDeath(minecraftAccountId: string, message: string, createdAt = new Date()): Promise<void> {
  await prisma.accountDeath.create({ data: { minecraftAccountId, message, createdAt } });
  changed();
}

/** Unread deaths of the accounts on the user's dashboard, newest first. Nobody sees what happened before they had a login. */
export async function listUnreadDeaths(session: SessionContext): Promise<UnreadDeath[]> {
  const user = await prisma.user.findUnique({ where: { id: session.user.id }, select: { createdAt: true } });
  if (!user) return [];
  const accounts = await prisma.minecraftAccount.findMany({
    where: { AND: [dashboardAccounts(session), { deaths: { some: { createdAt: { gt: user.createdAt } } } }] },
    select: {
      id: true, name: true, displayName: true,
      deaths: { where: { createdAt: { gt: user.createdAt } }, orderBy: { createdAt: "desc" }, take: 100, select: { message: true, createdAt: true } },
      deathReads: { where: { userId: session.user.id }, select: { readAt: true } },
    },
  });
  return accounts.flatMap(account => {
    const readAt = account.deathReads[0]?.readAt.getTime() ?? 0;
    const unread = account.deaths.filter(death => death.createdAt.getTime() > readAt);
    return unread.length ? [{ accountId: account.id, name: account.displayName.trim() || account.name,
      message: unread[0].message, at: unread[0].createdAt.toISOString(), count: unread.length }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at));
}

/** Everything up to `until` was seen; a death that happened meanwhile stays unread. */
export async function markDeathsRead(userId: string, minecraftAccountId: string, until: Date): Promise<void> {
  const key = { userId_minecraftAccountId: { userId, minecraftAccountId } };
  const current = await prisma.deathRead.findUnique({ where: key, select: { readAt: true } });
  const readAt = new Date(Math.min(Date.now(), Math.max(until.getTime(), current?.readAt.getTime() ?? 0)));
  await prisma.deathRead.upsert({ where: key, create: { userId, minecraftAccountId, readAt }, update: { readAt } });
  changed();
}

export async function pruneOldDeaths(now = Date.now()): Promise<void> {
  await prisma.accountDeath.deleteMany({ where: { createdAt: { lt: new Date(now - KEEP_MS) } } });
}
