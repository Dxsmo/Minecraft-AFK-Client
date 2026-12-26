import { nanoid } from "nanoid";
import { prisma } from "../database/prisma.js";
import { config } from "../config/config.js";
import type { Role, User } from "@prisma/client";
import { ipNetwork } from "../security/ipAddress.js";

export interface SessionContext {
  sessionId: string;
  csrfToken: string;
  user: Pick<User, "id" | "username" | "role" | "status">;
}

type Revocation = { sessionId?: string; userId?: string };
const revocationListeners = new Set<(revocation: Revocation) => void>();
export function onSessionsRevoked(listener: (revocation: Revocation) => void) {
  revocationListeners.add(listener);
  return () => { revocationListeners.delete(listener); };
}
function notifyRevocation(revocation: Revocation) {
  for (const listener of revocationListeners) listener(revocation);
}

/**
 * Server-side session store backed by SQLite via Prisma. Chosen over JWT so
 * sessions can be revoked instantly (logout, disabled user, admin action)
 * without needing a token blocklist.
 */
export async function createSession(
  userId: string,
  meta: { userAgent?: string; ipAddress?: string },
): Promise<{ sessionId: string; csrfToken: string; expiresAt: Date }> {
  const sessionId = nanoid(48);
  const csrfToken = nanoid(32);
  const expiresAt = new Date(Date.now() + config.session.ttlHours * 60 * 60 * 1000);

  await prisma.session.create({
    data: {
      id: sessionId,
      userId,
      csrfToken,
      expiresAt,
      userAgent: meta.userAgent,
      ipAddress: meta.ipAddress,
    },
  });

  return { sessionId, csrfToken, expiresAt };
}

export async function getSession(sessionId: string): Promise<SessionContext | null> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    select: {
      id: true, csrfToken: true, expiresAt: true,
      user: { select: { id: true, username: true, role: true, status: true } },
    },
  });

  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) {
    await prisma.session.delete({ where: { id: sessionId } }).catch(() => undefined);
    return null;
  }
  if (session.user.status === "DISABLED") return null;

  return {
    sessionId: session.id,
    csrfToken: session.csrfToken,
    user: {
      id: session.user.id,
      username: session.user.username,
      role: session.user.role as Role,
      status: session.user.status,
    },
  };
}

export async function destroySession(sessionId: string): Promise<void> {
  await prisma.session.deleteMany({ where: { id: sessionId } });
  notifyRevocation({ sessionId });
}

export async function destroyAllUserSessions(userId: string): Promise<void> {
  await prisma.session.deleteMany({ where: { userId } });
  notifyRevocation({ userId });
}

export async function destroyOtherSessions(userId: string, keepSessionId: string): Promise<void> {
  const sessions = await prisma.session.findMany({ where: { userId, id: { not: keepSessionId } }, select: { id: true } });
  await prisma.session.deleteMany({ where: { id: { in: sessions.map(session => session.id) } } });
  for (const session of sessions) notifyRevocation({ sessionId: session.id });
}

/** Ends every session that was started from a banned network, except the acting admin's own. */
export async function destroySessionsFromNetwork(network: string, keepSessionId?: string): Promise<number> {
  const sessions = await prisma.session.findMany({ where: { ipAddress: { not: null } }, select: { id: true, ipAddress: true } });
  const ended = sessions.filter(session => session.id !== keepSessionId && ipNetwork(session.ipAddress!) === network);
  await prisma.session.deleteMany({ where: { id: { in: ended.map(session => session.id) } } });
  for (const session of ended) notifyRevocation({ sessionId: session.id });
  return ended.length;
}

/**
 * Wipes every session on the server. Called once at process startup so a
 * backend restart always forces everyone to log in again (in addition to
 * the login/change-password cookies being non-persistent browser-session
 * cookies, which handle the "closing the browser" case).
 */
export async function clearAllSessions(): Promise<void> {
  await prisma.session.deleteMany({});
  notifyRevocation({});
}

/** Periodically clears expired sessions to keep the table small on the Pi. */
export async function pruneExpiredSessions(): Promise<void> {
  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
}
