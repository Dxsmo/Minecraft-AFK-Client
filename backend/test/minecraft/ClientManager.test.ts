import { afterEach, describe, expect, it, vi } from "vitest";
import type { MinecraftAccount } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { MinecraftClient } from "../../src/minecraft/MinecraftClient.js";
import { ClientManager } from "../../src/minecraft/ClientManager.js";
import { prisma } from "../../src/database/prisma.js";
import type { ClientStatus } from "../../src/minecraft/types.js";

afterEach(() => vi.restoreAllMocks());

function account(id: string, edition: "JAVA" | "BEDROCK" = "JAVA"): MinecraftAccount {
  return {
    id, name: id, serverHost: "localhost", serverPort: 25565, minecraftVersion: "",
    edition, authType: "OFFLINE", credentialsSecret: null, credentialsPassword: null,
    crouchEnabled: true, autoReconnect: true, autoSellEnabled: false,
    autoSellIntervalSeconds: 60, autoSellCommand: "/sell", spawnerType: "", spawnerActions: "{}", autoPayTimes: "00:00", autoPayReceivers: "[]",
  } as MinecraftAccount;
}

describe("restart all online Minecraft accounts", () => {
  it("takes one online snapshot, restarts both editions once and leaves other states alone", () => {
    const manager = new ClientManager();
    const persistence = vi.spyOn(prisma.minecraftAccount, "update").mockResolvedValue({} as MinecraftAccount);
    const states: ClientStatus[] = ["ONLINE", "ONLINE", "OFFLINE", "CONNECTING", "RECONNECTING", "ERROR"];
    const clients = states.map((state, index) => {
      const client = manager.register(account(`account-${index}`, index === 1 ? "BEDROCK" : "JAVA"));
      vi.spyOn(client, "getStatus").mockImplementation(() => ({
        id: `account-${index}`, name: `account-${index}`, status: states[index], serverHost: "localhost", serverPort: 25565,
      }));
      const restart = vi.spyOn(client, "restart").mockImplementation(() => { states[index] = "OFFLINE"; });
      return { client, restart, state };
    });
    expect(manager.restartAllOnline()).toEqual({ restarted: ["account-0", "account-1"], failed: [] });
    for (const [index, entry] of clients.entries()) expect(entry.restart).toHaveBeenCalledTimes(index < 2 ? 1 : 0);
    expect(persistence).toHaveBeenCalledTimes(2);
    expect(manager.restartAllOnline()).toEqual({ restarted: [], failed: [] });
    expect(clients[0].restart).toHaveBeenCalledTimes(1);
    expect(clients[1].restart).toHaveBeenCalledTimes(1);
  });

  it("continues restarting other online accounts when one fails", () => {
    const manager = new ClientManager();
    vi.spyOn(prisma.minecraftAccount, "update").mockResolvedValue({} as MinecraftAccount);
    const first = manager.register(account("first"));
    const second = manager.register(account("second", "BEDROCK"));
    for (const client of [first, second]) {
      vi.spyOn(client, "getStatus").mockReturnValue({ id: "unused", name: "unused", status: "ONLINE", serverHost: "localhost", serverPort: 25565 });
    }
    vi.spyOn(first, "restart").mockImplementation(() => { throw Error("restart failed"); });
    const restart = vi.spyOn(second, "restart").mockImplementation(() => {});
    expect(manager.restartAllOnline()).toEqual({ restarted: ["second"], failed: ["first"] });
    expect(restart).toHaveBeenCalledOnce();
  });
});

it("awaits every shared-JVM bot stop before shutdown completes", async () => {
  const manager = new ClientManager();
  const one = manager.register(account("stop-one")), two = manager.register(account("stop-two"));
  let finishOne!: () => void, finishTwo!: () => void, finished = false;
  const first = vi.spyOn(one, "shutdown").mockImplementation(() => new Promise<void>(resolve => { finishOne = resolve; }));
  const second = vi.spyOn(two, "shutdown").mockImplementation(() => new Promise<void>(resolve => { finishTwo = resolve; }));
  const shutdown = manager.shutdownAll().then(() => { finished = true; });
  expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce();
  finishOne(); await Promise.resolve(); expect(finished).toBe(false);
  finishTwo(); await shutdown; expect(finished).toBe(true);
});

describe("accounts of disabled users", () => {
  const created: string[] = [];
  afterEach(async () => { await prisma.minecraftAccount.deleteMany(); await prisma.user.deleteMany({ where: { id: { in: created.splice(0) } } }); });
  async function owned(status: "ACTIVE" | "DISABLED", name: string) {
    const user = await prisma.user.create({ data: { username: `${name}-${randomUUID()}`, passwordHash: "x", status } });
    created.push(user.id);
    const row = await prisma.minecraftAccount.create({ data: { name, serverHost: "localhost", autoStart: true, createdById: user.id } });
    return { user, row };
  }

  it("stay offline at startup while everyone else's come back", async () => {
    await prisma.minecraftAccount.deleteMany();
    const active = await owned("ACTIVE", "active"), disabled = await owned("DISABLED", "disabled");
    const connect = vi.spyOn(MinecraftClient.prototype, "connect").mockImplementation(() => {});
    const manager = new ClientManager();
    await manager.loadAll();
    expect(connect.mock.contexts).toEqual([manager.get(active.row.id)]);
    expect(await prisma.minecraftAccount.findUnique({ where: { id: disabled.row.id } })).toMatchObject({ autoStart: false });
  });

  it("are stopped the moment the user is disabled, also while reconnecting", async () => {
    const mine = await owned("ACTIVE", "mine"), other = await owned("ACTIVE", "other");
    const manager = new ClientManager(), client = manager.register(mine.row), untouched = manager.register(other.row);
    vi.spyOn(client, "getStatus").mockReturnValue({ id: mine.row.id, name: "mine", status: "RECONNECTING", serverHost: "localhost", serverPort: 25565 });
    const stop = vi.spyOn(client, "disconnect").mockImplementation(() => {}), keep = vi.spyOn(untouched, "disconnect");
    expect(await manager.stopAccountsOf(mine.user.id)).toBe(1);
    expect(stop).toHaveBeenCalledOnce(); expect(keep).not.toHaveBeenCalled();
    expect(await prisma.minecraftAccount.findMany({ orderBy: { name: "asc" }, select: { name: true, autoStart: true } })).toEqual([{ name: "mine", autoStart: false }, { name: "other", autoStart: true }]);
  });
});
