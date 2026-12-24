import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { buildApp } from "../../src/app.js";
import { prisma } from "../../src/database/prisma.js";
import { config } from "../../src/config/config.js";
import { hashPassword } from "../../src/auth/password.js";
import { createSession } from "../../src/auth/session.js";
import { isIpBanned, loadBannedIps, unbanIp } from "../../src/security/ipBans.js";
import { importSessionLogins, pruneLoginEvents, recordLogin } from "../../src/security/loginEvents.js";
import { ipNetwork, isLocalAddress } from "../../src/security/ipAddress.js";
import { listDashboardAccountsForSession, listAccountsForSession } from "../../src/accounts/service.js";
import { getPreferences, updatePreferences } from "../../src/profile/service.js";
import { listUsers } from "../../src/users/service.js";

let app: Awaited<ReturnType<typeof buildApp>>, passwordHash: string;
let admin: { id: string }, user: { id: string }, adminSession: { sessionId: string; csrfToken: string };
const ADMIN_IP = "198.51.100.1";
const from = (ip: string) => ({ "x-forwarded-for": ip, "user-agent": "Mozilla/5.0 (Windows NT 10.0) Firefox/140.0" });
const asAdmin = (ip = ADMIN_IP) => ({ ...from(ip), cookie: `${config.session.cookieName}=${adminSession.sessionId}`, "x-csrf-token": adminSession.csrfToken });
const login = (ip: string, username = "login-user", password = "correct-password") =>
  app.inject({ method: "POST", url: "/api/auth/login", headers: from(ip), payload: { username, password } });
const logins = async (query = "") => (await app.inject({ url: `/api/security/logins${query}`, headers: asAdmin() })).json();

beforeAll(async () => { passwordHash = await hashPassword("correct-password"); app = await buildApp(); await app.listen({ host: "127.0.0.1", port: 0 }); });
beforeEach(async () => {
  await prisma.minecraftAccount.deleteMany(); await prisma.loginEvent.deleteMany(); await prisma.bannedIp.deleteMany(); await prisma.user.deleteMany();
  await loadBannedIps();
  admin = await prisma.user.create({ data: { username: "login-admin", passwordHash, role: "ADMIN" } });
  user = await prisma.user.create({ data: { username: "login-user", passwordHash } });
  adminSession = await createSession(admin.id, { ipAddress: ADMIN_IP });
});
afterAll(async () => {
  await prisma.bannedIp.deleteMany(); await prisma.loginEvent.deleteMany(); await prisma.user.deleteMany(); await loadBannedIps();
  await app.close();
});

describe("login history", () => {
  it("records every attempt with address and device, marks new addresses, and never stores unknown names", async () => {
    expect((await login("203.0.113.7")).statusCode).toBe(200);
    expect((await login("203.0.113.7", "login-user", "wrong")).statusCode).toBe(401);
    expect((await login("203.0.113.99", "My secret password", "x")).statusCode).toBe(401);
    expect((await login("203.0.113.50")).statusCode).toBe(200);
    const result = await logins();
    expect(result).toMatchObject({ currentIp: ADMIN_IP, hasMore: false });
    expect(result.logins.map((entry: any) => [entry.username, entry.ip, entry.success, entry.newNetwork])).toEqual([
      ["login-user", "203.0.113.50", true, true], [null, "203.0.113.99", false, false],
      ["login-user", "203.0.113.7", false, false], ["login-user", "203.0.113.7", true, false],
    ]);
    expect(result.logins[0].userAgent).toContain("Firefox");
    expect(JSON.stringify(result)).not.toContain("secret password");
  });

  it("filters by user and says when there are older entries", async () => {
    for (let i = 0; i < 5; i++) await prisma.loginEvent.create({ data: { userId: user.id, username: "login-user", ip: "203.0.113.7", network: "203.0.113.7", success: true, createdAt: new Date(1_800_000_000_000 + i * 1000) } });
    await recordLogin({ user: { id: admin.id, username: "login-admin" }, ip: ADMIN_IP, success: true });
    const page = await logins(`?userId=${user.id}&limit=3`);
    expect(page.logins).toHaveLength(3); expect(page.hasMore).toBe(true);
    expect((await logins(`?userId=${user.id}`))).toMatchObject({ hasMore: false, logins: Array(5).fill({ username: "login-user" }) });
    expect((await logins()).logins).toHaveLength(6);
  });

  it("is only for admins", async () => {
    const session = await createSession(user.id, {});
    const cookie = `${config.session.cookieName}=${session.sessionId}`;
    for (const url of ["/api/security/logins", "/api/system/monitor", "/api/system/monitor/history"]) {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(403);
    }
    expect((await app.inject({ url: "/api/system/monitor", headers: asAdmin() })).json().processes[0].name).toBe("Website & Steuerung");
  });

  it("starts with the addresses of existing sessions once and forgets entries after 90 days", async () => {
    await createSession(user.id, { ipAddress: "203.0.113.7", userAgent: "Phone" });
    expect(await importSessionLogins()).toBe(2); expect(await importSessionLogins()).toBe(0);
    expect((await logins(`?userId=${user.id}`)).logins[0]).toMatchObject({ ip: "203.0.113.7", userAgent: "Phone", success: true });
    await pruneLoginEvents(Date.now() + 91 * 24 * 3_600_000);
    expect(await prisma.loginEvent.count()).toBe(0);
  });
});

describe("IP bans", () => {
  const ban = (ip: string, reason?: string) => app.inject({ method: "POST", url: "/api/security/ip-bans", headers: asAdmin(), payload: { ip, reason } });

  it("throws a banned visitor out at once: session, open live connection and new requests", async () => {
    const signedIn = await login("203.0.113.7");
    const cookie = `${config.session.cookieName}=${signedIn.cookies.find(entry => entry.name === config.session.cookieName)!.value}`;
    const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws/dashboard`, { headers: { cookie, origin: config.publicOrigin, "x-forwarded-for": "203.0.113.7" } });
    await once(socket, "open");
    const closed = once(socket, "close");
    expect((await ban("203.0.113.7", "fremd")).json()).toEqual({ ok: true, ip: "203.0.113.7", endedSessions: 1 });
    await closed;
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie, ...from("203.0.113.7") } })).statusCode).toBe(403);
    expect((await login("203.0.113.7")).statusCode).toBe(403);
    // A new address does not bring the old session back.
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie, ...from("203.0.113.8") } })).statusCode).toBe(401);
    expect((await logins()).logins.find((entry: any) => entry.ip === "203.0.113.7").banned).toBe(true);
    expect((await app.inject({ method: "DELETE", url: "/api/security/ip-bans/203.0.113.7", headers: asAdmin() })).statusCode).toBe(204);
    expect((await login("203.0.113.7")).statusCode).toBe(200);
  });

  it("bans an IPv6 household as a whole, so a new random address does not help", async () => {
    expect((await ban("2001:db8:12:34:aaaa::1")).json().ip).toBe("2001:db8:12:34::");
    expect(isIpBanned("2001:db8:12:34:ffff:1:2:3")).toBe(true); expect(isIpBanned("2001:db8:12:35::1")).toBe(false);
    await loadBannedIps(); expect(isIpBanned("2001:0db8:0012:0034::9")).toBe(true);
    await unbanIp("2001:db8:12:34::"); expect(isIpBanned("2001:db8:12:34::1")).toBe(false);
    expect(await prisma.bannedIp.count()).toBe(0);
  });

  it("refuses to lock out the admin or the proxy", async () => {
    expect((await ban(ADMIN_IP)).statusCode).toBe(400);
    expect((await ban(`::ffff:${ADMIN_IP}`)).statusCode).toBe(400);
    for (const ip of ["127.0.0.1", "172.18.0.1", "192.168.178.20", "fd00::1"]) expect((await ban(ip)).json().error).toContain("Local network");
    expect(await prisma.bannedIp.count()).toBe(0);
  });

  it("normalizes addresses", () => {
    expect(ipNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7"); expect(ipNetwork("2001:DB8::1")).toBe("2001:db8:0:0::");
    expect(ipNetwork("::1")).toBe("0:0:0:0::"); expect(ipNetwork("unknown")).toBe("unknown");
    expect(isLocalAddress("8.8.8.8")).toBe(false); expect(isLocalAddress("2001:db8::1")).toBe(false); expect(isLocalAddress("unknown")).toBe(false);
  });
});

it("hides accounts of disabled users from the admin dashboard, keeps ordering working and brings them back", async () => {
  const [kept, hidden, legacy] = await Promise.all([admin.id, user.id, null].map((createdById, i) =>
    prisma.minecraftAccount.create({ data: { name: `hide-${i}`, serverHost: "localhost", createdById, dashboardOrder: i } })));
  const session = { sessionId: "s", csrfToken: "c", user: { id: admin.id, username: "login-admin", role: "ADMIN", status: "ACTIVE" } } as const;
  const ids = async () => (await listDashboardAccountsForSession(session)).map(account => account.id);
  expect((await ids()).sort()).toEqual([kept.id, hidden.id, legacy.id].sort());
  await updatePreferences(session, { accountOrder: [hidden.id, legacy.id, kept.id] });
  await prisma.user.update({ where: { id: user.id }, data: { status: "DISABLED" } });
  expect(await ids()).toEqual([legacy.id, kept.id]);
  expect((await getPreferences(session)).preferences.accountOrder).toEqual([legacy.id, kept.id]);
  await updatePreferences(session, { accountOrder: [kept.id, legacy.id] });
  expect(await ids()).toEqual([kept.id, legacy.id]);
  // Nothing is deleted: still reachable for admins and back after enabling the user.
  expect(await listAccountsForSession(session)).toHaveLength(3);
  expect((await listUsers()).map(entry => entry.status)).toEqual(["ACTIVE", "DISABLED"]);
  await prisma.user.update({ where: { id: user.id }, data: { status: "ACTIVE" } });
  expect((await ids()).sort()).toEqual([kept.id, hidden.id, legacy.id].sort());
});
