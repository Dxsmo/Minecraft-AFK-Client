import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { buildApp } from "../../src/app.js";
import { createSession } from "../../src/auth/session.js";
import { config } from "../../src/config/config.js";
import { prisma } from "../../src/database/prisma.js";
import { recordDeath, type UnreadDeath } from "../../src/deaths/service.js";
import { clientManager } from "../../src/minecraft/ClientManager.js";

let app: Awaited<ReturnType<typeof buildApp>>, port: number;
beforeAll(async () => { app = await buildApp(); await app.listen({ host: "127.0.0.1", port: 0 }); port = (app.server.address() as AddressInfo).port; });
afterAll(async () => { await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany(); await app.close(); });

it("shows deaths only to users with access, on every open page, until each user opened them", async () => {
  await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany();
  const past = new Date(Date.now() - 86_400_000);
  const make = async (username: string, role: "ADMIN" | "USER") => {
    const user = await prisma.user.create({ data: { username, passwordHash: "x", role, createdAt: past } });
    return { user, session: await createSession(user.id, {}) };
  };
  const owner = await make("death-owner", "USER"), stranger = await make("death-stranger", "USER"), admin = await make("death-admin", "ADMIN");
  const account = await prisma.minecraftAccount.create({ data: { name: ".Mogli Söhne", serverHost: "localhost", createdById: owner.user.id,
    assignments: { create: { userId: owner.user.id } } } });
  const headers = (who: typeof owner) => ({ cookie: `${config.session.cookieName}=${who.session.sessionId}`, "x-csrf-token": who.session.csrfToken });
  const open = async (who: typeof owner) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/deaths`, { headers: { ...headers(who), origin: config.publicOrigin } });
    const lists: UnreadDeath[][] = [];
    socket.on("message", raw => { const message = JSON.parse(raw.toString()); if (message.type === "deaths") lists.push(message.deaths); });
    await once(socket, "open");
    return { socket, lists };
  };
  const read = (who: typeof owner, until: unknown) => app.inject({ method: "POST", url: `/api/deaths/${account.id}/read`, headers: headers(who), payload: { until } });

  await recordDeath(account.id, "Older than the login", new Date(past.getTime() - 1000));
  const first = new Date(Date.now() - 60_000);
  await recordDeath(account.id, "Du bist aus der Welt gefallen.", first);
  const pages = [await open(owner), await open(owner), await open(admin)], foreign = await open(stranger);
  const expected = [{ accountId: account.id, name: ".Mogli Söhne", message: "Du bist aus der Welt gefallen.", at: first.toISOString(), count: 1 }];
  await vi.waitFor(() => { for (const page of pages) expect(page.lists.at(-1)).toEqual(expected); expect(foreign.lists.at(-1)).toEqual([]); });

  // The next one arrives without a reload.
  await recordDeath(account.id, "Du wurdest von Alex getötet.");
  await vi.waitFor(() => { for (const page of pages) expect(page.lists.at(-1)).toMatchObject([{ message: "Du wurdest von Alex getötet.", count: 2 }]); });
  const newest = pages[0].lists.at(-1)![0].at;

  expect((await read(stranger, newest)).statusCode).toBe(404);
  expect((await read(owner, "yesterday")).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: `/api/deaths/${account.id}/read`, payload: { until: newest } })).statusCode).toBe(401);
  // Only what the clicked notification showed counts as read.
  expect((await read(owner, first.toISOString())).statusCode).toBe(204);
  await vi.waitFor(() => expect(pages[1].lists.at(-1)).toMatchObject([{ count: 1 }]));
  expect((await read(owner, newest)).statusCode).toBe(204);
  await vi.waitFor(() => { expect(pages[0].lists.at(-1)).toEqual([]); expect(pages[1].lists.at(-1)).toEqual([]); });
  expect(pages[2].lists.at(-1)).toMatchObject([{ count: 2 }]); // everyone for themselves
  for (const { socket } of [...pages, foreign]) socket.terminate();

  // The real client's event ends up in the same place.
  const client = clientManager.register(account);
  client.emit("death", { minecraftAccountId: account.id, message: "Du bist ertrunken." });
  await vi.waitFor(async () => expect(await prisma.accountDeath.count({ where: { message: "Du bist ertrunken." } })).toBe(1));
  await prisma.minecraftAccount.delete({ where: { id: account.id } });
  expect(await prisma.accountDeath.count() + await prisma.deathRead.count()).toBe(0);
  clientManager.unregister(account.id);
});

it("saves PAY names and pays only them, and serves the hearts", async () => {
  const user = await prisma.user.create({ data: { username: "pay-user", passwordHash: "x" } }), session = await createSession(user.id, {});
  const account = await prisma.minecraftAccount.create({ data: { name: "payer", serverHost: "localhost", assignments: { create: { userId: user.id } } } });
  const client = clientManager.register(account), payTo = vi.spyOn(client, "payTo").mockReturnValue("OK");
  const send = (method: "PUT" | "POST" | "GET", path: string, payload?: object) => app.inject({ method, url: `/api/minecraft/accounts/${account.id}${path}`, payload,
    headers: { cookie: `${config.session.cookieName}=${session.sessionId}`, "x-csrf-token": session.csrfToken } });
  expect((await send("PUT", "/pay-names", { names: ["Desmodus", ".BuOG7527", "Desmodus"] })).json()).toEqual({ names: ["Desmodus", ".BuOG7527"] });
  expect((await send("PUT", "/pay-names", { names: ["a b"] })).statusCode).toBe(400);
  expect((await send("PUT", "/tpa-names", { names: ["Weit"] })).json()).toEqual({ names: ["Weit"] });
  expect((await send("GET", "")).json()).toMatchObject({ payNames: ["Desmodus", ".BuOG7527"], tpaNames: ["Weit"], autoPayReceivers: [] });
  expect((await send("POST", "/pay", { name: "Weit" })).statusCode).toBe(409);
  expect(payTo).not.toHaveBeenCalled();
  expect((await send("POST", "/pay", { name: ".BuOG7527" })).json()).toEqual({ ok: true });
  expect(payTo).toHaveBeenCalledExactlyOnceWith(".BuOG7527");
  payTo.mockReturnValue("OFFLINE");
  expect((await send("POST", "/pay", { name: ".BuOG7527" })).json().error).toContain("online");
  clientManager.unregister(account.id);

  for (const name of ["hardcore_full.png", "container_hardcore.png"]) {
    const heart = await app.inject({ url: `/api/assets/heart/${name}` });
    expect(heart.headers["content-type"]).toBe("image/png"); expect(heart.rawPayload.subarray(1, 4).toString()).toBe("PNG");
  }
  expect((await app.inject({ url: "/api/assets/heart/..%2F..%2Ffull.png" })).statusCode).toBe(404);
});
