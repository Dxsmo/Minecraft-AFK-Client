import { prisma } from "../database/prisma.js";
import type { CreateAccountInput, UpdateAccountInput } from "./schemas.js";
import type { SessionContext } from "../auth/session.js";
import { parseSpawnerActions } from "../minecraft/spawners.js";
import { parseNameList } from "../minecraft/quickActions.js";
import { parsePayShares, parsePayTimes } from "../minecraft/autoPay.js";
import { dashboardAccounts } from "./visibility.js";
import { applyAccountOrder, getAccountOrder, updatePreferences } from "../profile/service.js";

/** Decode the remaining JSON settings for API clients. */
function present<T extends { id: string; image: { revision: string } | null; spawnerActions: string; homesJson: string; tpaNames: string; payNames: string; autoPayTimes: string; autoPayReceivers: string }>(account: T) {
  const { image, spawnerActions, homesJson, tpaNames, payNames, autoPayTimes, autoPayReceivers, ...rest } = account;
  return { ...rest, imageUrl: image ? `/api/minecraft/accounts/${account.id}/image?v=${image.revision}` : null,
    spawnerActions: parseSpawnerActions(spawnerActions),
    autoPayTimes: parsePayTimes(autoPayTimes), autoPayReceivers: parsePayShares(autoPayReceivers),
    homes: parseNameList(homesJson, "home"), tpaNames: parseNameList(tpaNames, "tpa"), payNames: parseNameList(payNames, "tpa") };
}

/**
 * Fields safe to expose to any authorized viewer. `credentialsSecret` is
 * intentionally excluded so Minecraft credentials never reach the frontend,
 * satisfying the "no sensitive Minecraft credentials to the client" requirement.
 */
const publicAccountSelect = {
  id: true,
  name: true,
  displayName: true,
  minecraftVersion: true,
  serverHost: true,
  serverPort: true,
  edition: true,
  authType: true,
  crouchEnabled: true,
  autoButton: true,
  autoReconnect: true,
  notes: true,
  autoSellEnabled: true,
  autoSellIntervalSeconds: true,
  autoSellCommand: true,
  lastSellAt: true,
  spawnerType: true,
  spawnerActions: true,
  spawnerMode: true,
  spawnerEnabled: true,
  spawnerIntervalMinutes: true,
  autoPayEnabled: true,
  autoPayReceivers: true,
  autoPayTimes: true,
  homesJson: true,
  tpaNames: true,
  payNames: true,
  status: true,
  dashboardOrder: true,
  createdAt: true,
  updatedAt: true,
  image: { select: { revision: true } },
  createdBy: { select: { id: true, username: true, minecraftUsername: true } },
  assignments: {
    select: { userId: true, user: { select: { id: true, username: true } } },
  },
} as const;

export async function listAccountsForSession(session: SessionContext) {
  const accounts =
    session.user.role === "ADMIN"
      ? await prisma.minecraftAccount.findMany({ select: publicAccountSelect, orderBy: [{ dashboardOrder: "asc" }, { name: "asc" }] })
      : await prisma.minecraftAccount.findMany({
          where: { assignments: { some: { userId: session.user.id } } },
          select: publicAccountSelect,
          orderBy: [{ dashboardOrder: "asc" }, { name: "asc" }],
        });
  return applyAccountOrder(accounts, await getAccountOrder(session.user.id)).map(present);
}

/** Dashboard cards need neither assignment lists nor all behavior settings. */
export async function listDashboardAccountsForSession(session: SessionContext) {
  const accounts = await prisma.minecraftAccount.findMany({
    where: dashboardAccounts(session),
    orderBy: [{ dashboardOrder: "asc" }, { name: "asc" }],
    select: {
      id: true, name: true, displayName: true, minecraftVersion: true,
      serverHost: true, serverPort: true, edition: true, notes: true,
      status: true, lastSellAt: true,
      image: { select: { revision: true } },
      createdBy: publicAccountSelect.createdBy,
    },
  });
  return applyAccountOrder(accounts, await getAccountOrder(session.user.id)).map(({ image, ...account }) => ({
    ...account, imageUrl: image ? `/api/minecraft/accounts/${account.id}/image?v=${image.revision}` : null,
  }));
}

export async function getAccountForSession(session: SessionContext, id: string) {
  const account = await prisma.minecraftAccount.findUnique({ where: { id }, select: publicAccountSelect });
  if (!account) return null;
  if (session.user.role !== "ADMIN" && !account.assignments.some((a) => a.userId === session.user.id)) {
    return null;
  }
  return present(account);
}

/** Returns true if the session's user may operate (start/stop/command/etc.) this account. */
export async function canAccessAccount(session: SessionContext, id: string): Promise<boolean> {
  if (session.user.role === "ADMIN") return true;
  const assignment = await prisma.userMinecraftAccount.findUnique({
    where: { userId_minecraftAccountId: { userId: session.user.id, minecraftAccountId: id } },
    select: { id: true },
  });
  return !!assignment;
}

/** Existence and current access in one small query, without loading settings or relations. */
export async function hasAccountAccess(session: SessionContext, id: string): Promise<boolean> {
  return !!await prisma.minecraftAccount.findFirst({
    where: { id, ...(session.user.role === "ADMIN" ? {} : { assignments: { some: { userId: session.user.id } } }) },
    select: { id: true },
  });
}

/**
 * Returns true if the session's user may grant/revoke *other* users' access to
 * this account. Allowed for admins (who can manage every account) and for the
 * account's own creator/operator. Admins always retain access regardless of the
 * assignment rows, so ticking an admin in the picker is purely cosmetic.
 */
export async function canManageAssignments(session: SessionContext, id: string): Promise<boolean> {
  if (session.user.role === "ADMIN") return true;
  const account = await prisma.minecraftAccount.findUnique({
    where: { id },
    select: { createdById: true },
  });
  return !!account && account.createdById === session.user.id && await canAccessAccount(session, id);
}

export async function createAccount(input: CreateAccountInput, creator: SessionContext) {
  const name = input.name.trim();
  const maxOrder = await prisma.minecraftAccount.aggregate({ _max: { dashboardOrder: true } });
  const account = await prisma.minecraftAccount.create({
    // Every account authenticates through the Microsoft device-code flow; no
    // password is stored (credentialsPassword stays null — the bot falls
    // straight through to device-code when it's absent).
    data: {
      ...input,
      name,
      authType: "MICROSOFT",
      credentialsPassword: null,
      createdById: creator.user.id,
      dashboardOrder: (maxOrder._max.dashboardOrder ?? -1) + 1,
    },
    select: publicAccountSelect,
  });

  // Non-admin creators automatically get access to their own account (admins
  // already see/manage every account regardless of assignment, so no row is
  // needed for them). Admins can grant additional users access afterwards.
  if (creator.user.role !== "ADMIN") {
    await setAssignments(account.id, [creator.user.id]);
    return (await getAccountForSession(creator, account.id))!;
  }
  return present(account);
}

/** Stores the names of the TPA or PAY quick buttons (deduplicated, original order). */
export async function setQuickNames(id: string, list: "tpaNames" | "payNames", names: string[]) {
  const unique = [...new Set(names)];
  await prisma.minecraftAccount.update({ where: { id }, data: { [list]: JSON.stringify(unique) } });
  return unique;
}

/** Only a saved name can be paid with the quick button. */
export async function hasPayName(id: string, name: string): Promise<boolean> {
  const account = await prisma.minecraftAccount.findUnique({ where: { id }, select: { payNames: true } });
  return parseNameList(account?.payNames, "tpa").includes(name);
}

export async function updateAccount(id: string, input: UpdateAccountInput) {
  const account = await prisma.minecraftAccount.update({ where: { id }, data: input, select: publicAccountSelect });
  return present(account);
}

/**
 * One-time-per-boot cleanup: remove any Minecraft passwords still stored on
 * legacy accounts. All accounts are kept intact — only the `credentialsPassword`
 * column is cleared, since sign-in now happens exclusively through the
 * interactive Microsoft device-code flow and the on-disk refresh token cache.
 * Idempotent: does nothing once no passwords remain.
 */
export async function purgeStoredPasswords(): Promise<number> {
  const res = await prisma.minecraftAccount.updateMany({
    where: { credentialsPassword: { not: null } },
    data: { credentialsPassword: null },
  });
  return res.count;
}

export async function deleteAccount(id: string) {
  await prisma.minecraftAccount.delete({ where: { id } });
  invalidateEarningsHistory(id);
}

export async function setAssignments(accountId: string, userIds: string[]) {
  const uniqueUserIds = Array.from(new Set(userIds));
  await prisma.$transaction([
    prisma.userMinecraftAccount.deleteMany({ where: { minecraftAccountId: accountId } }),
    prisma.userMinecraftAccount.createMany({
      data: uniqueUserIds.map((userId) => ({ userId, minecraftAccountId: accountId })),
    }),
  ]);
}

/** Persist the session user's order, without changing shared account rows. */
export async function reorderAccountsForSession(session: SessionContext, accountIds: string[]): Promise<boolean> {
  const visible = await prisma.minecraftAccount.findMany({ where: dashboardAccounts(session), select: { id: true } });
  const visibleIds = visible.map((a) => a.id);
  if (visibleIds.length !== accountIds.length) return false;
  const wanted = new Set(accountIds);
  if (wanted.size !== visibleIds.length) return false;
  for (const id of visibleIds) if (!wanted.has(id)) return false;

  await updatePreferences(session, { accountOrder: accountIds });
  return true;
}

/** Internal helper for ClientManager/commands module: includes the credentials field. */
export async function getFullAccount(id: string) {
  return prisma.minecraftAccount.findUnique({ where: { id } });
}

/** Keep a buffer so the oldest completed 24h graph interval stays intact. */
export async function pruneOldEarnings(now = Date.now()) {
  const result = await prisma.sellEarning.deleteMany({ where: { createdAt: { lt: new Date(now - 25 * 60 * 60_000) } } });
  historyCache.clear();
  return result;
}

/** Aggregate in SQLite: return three numbers rather than every sale in 24h. */
export async function getEarningsSummary(id: string) {
  const now = Date.now();
  const rows = await prisma.$queryRaw<Array<{ last5m: number | bigint; last1h: number | bigint; last24h: number | bigint }>>`
    SELECT
      COALESCE(SUM(CASE WHEN "createdAt" >= ${new Date(now - 5 * 60_000)} THEN ROUND("amount" * 100) ELSE 0 END), 0) AS "last5m",
      COALESCE(SUM(CASE WHEN "createdAt" >= ${new Date(now - 60 * 60_000)} THEN ROUND("amount" * 100) ELSE 0 END), 0) AS "last1h",
      COALESCE(SUM(ROUND("amount" * 100)), 0) AS "last24h"
    FROM "SellEarning"
    WHERE "minecraftAccountId" = ${id}
      AND "createdAt" >= ${new Date(now - 24 * 60 * 60_000)} AND "createdAt" <= ${new Date(now)}
  `;
  const totals = rows[0];
  return { last5m: Number(totals.last5m) / 100, last1h: Number(totals.last1h) / 100, last24h: Number(totals.last24h) / 100 };
}


export type EarningsRange = "30m" | "1h" | "6h" | "24h";
const EARNINGS_WINDOWS = {
  "30m": { durationMs: 30 * 60_000, bucketMs: 5 * 60_000 },
  "1h": { durationMs: 60 * 60_000, bucketMs: 5 * 60_000 },
  "6h": { durationMs: 6 * 60 * 60_000, bucketMs: 5 * 60_000 },
  "24h": { durationMs: 24 * 60 * 60_000, bucketMs: 5 * 60_000 },
} as const;

type EarningsHistory = Awaited<ReturnType<typeof aggregateEarningsHistory>>;
const historyCache = new Map<string, { end: number; expiresAt: number; data: Promise<EarningsHistory> }>();
const MAX_HISTORY_CACHE_ENTRIES = 256;

/** Invalidating pending entries also prevents an older result from being reused after a sale. */
export function invalidateEarningsHistory(id: string) {
  for (const range of Object.keys(EARNINGS_WINDOWS)) historyCache.delete(`${id}:${range}`);
}

/** Only completed intervals are cached; authorization is still checked on every HTTP request. */
export function getEarningsHistory(id: string, range: EarningsRange, now = Date.now()) {
  const bucketMs = EARNINGS_WINDOWS[range].bucketMs;
  const end = Math.floor(now / bucketMs) * bucketMs;
  const key = `${id}:${range}`;
  const existing = historyCache.get(key);
  if (existing && existing.end === end && existing.expiresAt > Date.now()) return existing.data;
  historyCache.delete(key);
  if (historyCache.size >= MAX_HISTORY_CACHE_ENTRIES) historyCache.delete(historyCache.keys().next().value!);
  const entry = { end, expiresAt: Date.now() + bucketMs - now % bucketMs, data: aggregateEarningsHistory(id, range, now) };
  historyCache.set(key, entry);
  void entry.data.catch(() => { if (historyCache.get(key) === entry) historyCache.delete(key); });
  return entry.data;
}

/** Completed clock-aligned intervals, aggregated with the account/time covering index. */
async function aggregateEarningsHistory(id: string, range: EarningsRange, now: number) {
  const { durationMs, bucketMs } = EARNINGS_WINDOWS[range];
  const end = Math.floor(now / bucketMs) * bucketMs;
  const start = end - durationMs;
  const count = durationMs / bucketMs;
  const rows = await prisma.$queryRaw<Array<{ bucket: number | bigint; cents: number | bigint }>>`
    SELECT CAST((CAST("createdAt" AS INTEGER) - ${start}) / ${bucketMs} AS INTEGER) AS "bucket",
      SUM(ROUND("amount" * 100)) AS "cents"
    FROM "SellEarning"
    WHERE "minecraftAccountId" = ${id}
      AND "createdAt" >= ${new Date(start)} AND "createdAt" < ${new Date(end)}
    GROUP BY "bucket"
  `;
  const cents = Array<number>(count).fill(0);
  for (const row of rows) {
    const index = Number(row.bucket);
    if (index >= 0 && index < count) cents[index] += Number(row.cents);
  }
  return {
    range, start: new Date(start).toISOString(), end: new Date(end).toISOString(), bucketMs,
    total: cents.reduce((sum, value) => sum + value, 0) / 100,
    points: cents.map((value, index) => ({ at: new Date(start + index * bucketMs).toISOString(), amount: value / 100 })),
  };
}
