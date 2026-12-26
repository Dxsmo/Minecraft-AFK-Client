import { prisma } from "../database/prisma.js";
import { ipNetwork, isLocalAddress } from "../security/ipAddress.js";

/** Every login renews this. Providers hand unused addresses to other customers. */
const TRUST_MS = 30 * 86_400_000;
const since = () => new Date(Date.now() - TRUST_MS);

/** Local addresses belong to the proxy or Docker: trusting one would trust everybody behind it. */
const networkOf = (ip: string): string | null => isLocalAddress(ip) ? null : ipNetwork(ip);

/** Remembers that this user confirmed a login from here with a second factor. */
export async function trustNetwork(userId: string, ip: string): Promise<void> {
  const network = networkOf(ip);
  if (!network) return;
  await prisma.trustedNetwork.deleteMany({ where: { userId, lastUsedAt: { lt: since() } } });
  await prisma.trustedNetwork.upsert({ where: { userId_network: { userId, network } }, create: { userId, network }, update: { lastUsedAt: new Date() } });
}

/** True when no code is needed from here; the login then extends the trust. */
export async function useTrustedNetwork(userId: string, ip: string): Promise<boolean> {
  const network = networkOf(ip);
  if (!network) return false;
  const { count } = await prisma.trustedNetwork.updateMany({ where: { userId, network, lastUsedAt: { gte: since() } }, data: { lastUsedAt: new Date() } });
  return count === 1;
}

export async function listTrustedNetworks(userId: string): Promise<string[]> {
  const rows = await prisma.trustedNetwork.findMany({ where: { userId, lastUsedAt: { gte: since() } }, orderBy: { lastUsedAt: "desc" }, select: { network: true } });
  return rows.map(row => row.network);
}

export async function forgetTrustedNetworks(userId: string): Promise<void> {
  await prisma.trustedNetwork.deleteMany({ where: { userId } });
}
