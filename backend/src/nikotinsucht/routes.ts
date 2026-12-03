import type { FastifyInstance } from "fastify";
import { NikotinRelay, mojangVerifier } from "./relay.js";

/**
 * Public, unauthenticated WebSocket for the "Desmos Nikotinsucht" mod.
 * It lives under /api so the existing Caddy config proxies it unchanged.
 * The Java client sends no Origin header; GET upgrades pass the origin hook.
 *
 * Env:
 *   NIKOTINSUCHT_RELAY=false            -> disable the endpoint
 *   NIKOTINSUCHT_ALLOW_UNVERIFIED=true  -> also accept offline/dev accounts
 */
export default async function nikotinsuchtRoutes(app: FastifyInstance) {
  if (process.env.NIKOTINSUCHT_RELAY === "false") return;
  const relay = new NikotinRelay({
    verify: mojangVerifier,
    allowUnverified: process.env.NIKOTINSUCHT_ALLOW_UNVERIFIED === "true",
  });
  app.addHook("onClose", async () => relay.close());

  app.get("/api/nikotinsucht/ws", {
    websocket: true,
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, (socket, req) => {
    relay.handle(socket, req.ip);
  });

  app.get("/api/nikotinsucht/status", async () => ({ ok: true, ...relay.stats() }));
}
