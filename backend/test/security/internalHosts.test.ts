import { afterAll, beforeAll, expect, it, vi } from "vitest";
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async (name: string) => {
  if (name === "home.example.net") return [{ address: "192.168.1.1", family: 4 }];
  if (name === "unknown.example.net") throw new Error("ENOTFOUND");
  return [{ address: "203.0.113.10", family: 4 }];
}) }));
import { buildApp } from "../../src/app.js";
import { createSession } from "../../src/auth/session.js";
import { config } from "../../src/config/config.js";
import { prisma } from "../../src/database/prisma.js";
import { isInternalHost } from "../../src/security/ipAddress.js";

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => { app = await buildApp(); await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany(); });
afterAll(async () => { await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany(); await app.close(); });

it("recognises every spelling of an address inside the home network", async () => {
  for (const host of ["localhost", "backend", "127.0.0.1", "127.1", "0x7f.0.0.1", "2130706433", "0.0.0.0", "10.0.0.5", "192.168.178.1", "172.18.0.2", "::1", "[::1]", "::", "fd00::1", "::ffff:192.168.0.1", "home.example.net", "HOME.example.net."])
    expect(await isInternalHost(host), host).toBe(true);
  for (const host of ["hugosmp.net", "203.0.113.7", "2001:db8::1", "unknown.example.net"]) expect(await isInternalHost(host), host).toBe(false);
});

it("lets only admins connect an account to the home network, and never blocks saving other settings", async () => {
  const [user, admin] = await Promise.all((["USER", "ADMIN"] as const).map(role => prisma.user.create({ data: { username: `host-${role}`, passwordHash: "x", role } })));
  const send = async (who: typeof user, method: "POST" | "PATCH", url: string, payload: object) => {
    const session = await createSession(who.id, {});
    return app.inject({ method, url: `/api/minecraft/accounts${url}`, payload, headers: { cookie: `${config.session.cookieName}=${session.sessionId}`, "x-csrf-token": session.csrfToken } });
  };
  const account = (name: string, serverHost: string) => ({ name, serverHost, credentialsSecret: "someone@example.com" });
  expect((await send(user, "POST", "", account("Inside", "192.168.178.1"))).statusCode).toBe(400);
  const { id } = (await send(user, "POST", "", account("Outside", "hugosmp.net"))).json();
  expect((await send(user, "PATCH", `/${id}`, { serverHost: "home.example.net" })).statusCode).toBe(400);
  expect((await send(admin, "PATCH", `/${id}`, { serverHost: "192.168.178.40" })).statusCode).toBe(200);
  expect((await send(user, "PATCH", `/${id}`, { serverHost: "192.168.178.40", notes: "still works" })).json()).toMatchObject({ notes: "still works", autoPayTimes: ["00:00"] });
});
