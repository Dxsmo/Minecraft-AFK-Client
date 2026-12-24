import type { Prisma } from "@prisma/client";
import type { SessionContext } from "../auth/session.js";

/**
 * Minecraft accounts on a user's dashboard. Admins see every account except
 * those uploaded by a disabled website user; the accounts themselves stay
 * untouched and reappear once that user is enabled again. Everyone else sees
 * the accounts assigned to them.
 */
export function dashboardAccounts(session: SessionContext): Prisma.MinecraftAccountWhereInput {
  return session.user.role === "ADMIN"
    ? { OR: [{ createdById: null }, { createdBy: { status: "ACTIVE" } }] }
    : { assignments: { some: { userId: session.user.id } } };
}
