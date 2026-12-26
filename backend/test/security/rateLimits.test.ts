import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../../src/app.js";
import { config } from "../../src/config/config.js";
import { createSession } from "../../src/auth/session.js";
import { prisma } from "../../src/database/prisma.js";
it("allows twice the configured login burst before responding 429", async () => {
  const app = await buildApp();
  try {
    expect(config.loginRateLimit.max).toBe(Number(process.env.LOGIN_RATE_LIMIT_MAX || 5) * 2);
    for (let i = 0; i < config.loginRateLimit.max; i++) {
      expect((await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "198.51.100.41", payload: {} })).statusCode).toBe(400);
    }
    const blocked = await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "198.51.100.41", payload: {} });
    expect(blocked.statusCode).toBe(429); expect(blocked.headers["retry-after"]).toBeDefined();
  } finally { await app.close(); }
});
it("allows 400 authenticated requests per minute and exempts catalog image loads", async () => {
  const app = await buildApp();
  const user = await prisma.user.create({ data: { username: `limit-${randomUUID()}`, passwordHash: "test" } });
  try {
    const session = await createSession(user.id, {});
    const request = { url: "/api/auth/me", remoteAddress: "198.51.100.42", headers: { cookie: `${config.session.cookieName}=${session.sessionId}` } };
    for (let i = 0; i < 400; i++) expect((await app.inject(request)).statusCode).toBe(200);
    expect((await app.inject(request)).statusCode).toBe(429);
    expect((await app.inject({ url: "/api/assets/account-items/diamond_sword.png", remoteAddress: request.remoteAddress })).statusCode).toBe(200);
  } finally { await app.close(); await prisma.user.delete({ where: { id: user.id } }); }
});
it("limits guessing the current password and counts a whole IPv6 connection as one visitor", async () => {
  const app = await buildApp();
  const user = await prisma.user.create({ data: { username: `limit-${randomUUID()}`, passwordHash: "test" } });
  try {
    const session = await createSession(user.id, {});
    const change = (host: number) => app.inject({ method: "POST", url: "/api/auth/change-password", remoteAddress: `2001:db8:5:5::${host}`, payload: { currentPassword: "guess", newPassword: "new-password" },
      headers: { cookie: `${config.session.cookieName}=${session.sessionId}`, "x-csrf-token": session.csrfToken } });
    for (let i = 1; i <= config.loginRateLimit.max; i++) expect((await change(i)).statusCode).toBe(401);
    expect((await change(99)).statusCode).toBe(429);
  } finally { await app.close(); await prisma.user.delete({ where: { id: user.id } }); }
});
it("never sends internal error messages to the browser", async () => {
  const app = await buildApp();
  const user = await prisma.user.create({ data: { username: `limit-${randomUUID()}`, passwordHash: "test" } });
  const failing = vi.spyOn(prisma.note, "findMany").mockRejectedValue(new Error("SQLITE: /app/data/afk.db is locked"));
  try {
    const session = await createSession(user.id, {});
    const response = await app.inject({ url: "/api/notes", headers: { cookie: `${config.session.cookieName}=${session.sessionId}` } });
    expect(response.statusCode).toBe(500); expect(response.json()).toEqual({ error: "Internal server error" });
  } finally { failing.mockRestore(); await app.close(); await prisma.user.delete({ where: { id: user.id } }); }
});
