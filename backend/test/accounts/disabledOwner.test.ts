import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { createSession } from "../../src/auth/session.js";
import { config } from "../../src/config/config.js";
import { prisma } from "../../src/database/prisma.js";
import { clientManager } from "../../src/minecraft/ClientManager.js";

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => { app = await buildApp(); });
afterAll(async () => { await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany(); await app.close(); });

it("stops the accounts of a user who is disabled and lets nobody start them until they are enabled again", async () => {
  await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany();
  const admin = await prisma.user.create({ data: { username: "owner-admin", passwordHash: "x", role: "ADMIN" } });
  const owner = await prisma.user.create({ data: { username: "owner-user", passwordHash: "x" } });
  const account = await prisma.minecraftAccount.create({ data: { name: "owned", serverHost: "localhost", autoStart: true, createdById: owner.id } });
  const client = clientManager.register(account);
  const connect = vi.spyOn(client, "connect").mockImplementation(() => {}), disconnect = vi.spyOn(client, "disconnect").mockImplementation(() => {});
  const session = await createSession(admin.id, {});
  const send = (method: "POST" | "PATCH", url: string, payload?: object) => app.inject({ method, url, payload,
    headers: { cookie: `${config.session.cookieName}=${session.sessionId}`, "x-csrf-token": session.csrfToken } });

  expect((await send("PATCH", `/api/users/${owner.id}`, { status: "DISABLED" })).statusCode).toBe(200);
  expect(disconnect).toHaveBeenCalledOnce();
  expect(await prisma.minecraftAccount.findUnique({ where: { id: account.id } })).toMatchObject({ autoStart: false });
  for (const action of ["start", "restart"]) expect((await send("POST", `/api/minecraft/accounts/${account.id}/${action}`)).statusCode).toBe(409);
  expect(connect).not.toHaveBeenCalled();

  await send("PATCH", `/api/users/${owner.id}`, { status: "ACTIVE" });
  expect(connect).not.toHaveBeenCalled(); // stays off until someone starts it
  expect((await send("POST", `/api/minecraft/accounts/${account.id}/start`)).statusCode).toBe(200);
  expect(connect).toHaveBeenCalledOnce();

  // Paying by hand needs a saved name and an account that is online.
  expect((await send("POST", `/api/minecraft/accounts/${account.id}/auto-pay`)).json().error).toContain("Minecraft name");
  clientManager.register(await prisma.minecraftAccount.update({ where: { id: account.id }, data: { autoPayReceivers: '[{"name":"Desmo","percent":100}]' } }));
  expect((await send("POST", `/api/minecraft/accounts/${account.id}/auto-pay`)).json().error).toContain("online");
  clientManager.unregister(account.id);
});
