import { prisma } from "../database/prisma.js";
import { logger } from "../logging/logger.js";
import { ipNetwork, isLocalAddress } from "./ipAddress.js";
import { isIpBanned } from "./ipBans.js";

/** Login addresses are personal data: keep them only as long as they are useful. */
const RETENTION_MS = 90 * 24 * 60 * 60_000;
const MAX_USER_AGENT = 300;

/**
 * Stores one login attempt. `user` is only set for an existing website user;
 * other typed names are not stored (people paste passwords into that field).
 * A failing write must never keep anybody from logging in.
 */
export async function recordLogin(event: { user?: { id: string; username: string } | null; ip: string; userAgent?: string; success: boolean }): Promise<void> {
  try {
    const network = ipNetwork(event.ip);
    let newNetwork = false;
    if (event.success && event.user) {
      const userId = event.user.id;
      const known = await prisma.loginEvent.findFirst({ where: { userId, success: true, network }, select: { id: true } });
      // The very first recorded login has nothing to compare with.
      newNetwork = !known && !!await prisma.loginEvent.findFirst({ where: { userId, success: true }, select: { id: true } });
    }
    await prisma.loginEvent.create({ data: {
      userId: event.user?.id ?? null, username: event.user?.username ?? null,
      ip: event.ip, network, userAgent: event.userAgent?.slice(0, MAX_USER_AGENT) ?? null, success: event.success, newNetwork,
    } });
  } catch (err) {
    logger.error({ err }, "Failed to store login event");
  }
}

/** Newest first, `limit + 1` rows are read to know whether there are more. */
export async function listLogins(query: { userId?: string; limit: number }, currentIp: string) {
  const rows = await prisma.loginEvent.findMany({
    where: query.userId ? { userId: query.userId } : {},
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    include: { user: { select: { id: true, username: true, status: true } } },
  });
  const own = ipNetwork(currentIp);
  return {
    currentIp,
    hasMore: rows.length > query.limit,
    logins: rows.slice(0, query.limit).map(({ user, username, userId: _userId, ...login }) => ({
      ...login, username: user?.username ?? username, user,
      banned: isIpBanned(login.ip), own: login.network === own, local: isLocalAddress(login.ip),
    })),
  };
}

/**
 * Sessions already knew their address before login events existed. Copy them
 * once (into an empty table) before startup clears all sessions, so the list
 * starts with everybody who was logged in.
 */
export async function importSessionLogins(): Promise<number> {
  if (await prisma.loginEvent.findFirst({ select: { id: true } })) return 0;
  const sessions = await prisma.session.findMany({
    where: { ipAddress: { not: null } },
    select: { ipAddress: true, userAgent: true, createdAt: true, user: { select: { id: true, username: true } } },
  });
  if (!sessions.length) return 0;
  const result = await prisma.loginEvent.createMany({ data: sessions.map(session => ({
    userId: session.user.id, username: session.user.username, ip: session.ipAddress!, network: ipNetwork(session.ipAddress!),
    userAgent: session.userAgent?.slice(0, MAX_USER_AGENT) ?? null, success: true, createdAt: session.createdAt,
  })) });
  return result.count;
}

export async function pruneLoginEvents(now = Date.now()): Promise<void> {
  await prisma.loginEvent.deleteMany({ where: { createdAt: { lt: new Date(now - RETENTION_MS) } } });
}
