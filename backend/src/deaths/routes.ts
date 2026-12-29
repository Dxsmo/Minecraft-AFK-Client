import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hasAccountAccess } from "../accounts/service.js";
import { authorizeSocket } from "../websocket/authorization.js";
import { listUnreadDeaths, markDeathsRead, onDeathsChanged } from "./service.js";

const readSchema = z.object({ until: z.iso.datetime() });

export default async function deathRoutes(app: FastifyInstance) {
  /** The complete list when the page opens and after every change. */
  app.get("/ws/deaths", { websocket: true }, (socket, req) => {
    const connection = authorizeSocket(socket, req);
    if (!connection) return;
    const { run, send, subscribe } = connection;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publish = () => run(async session => send({ type: "deaths", deaths: await listUnreadDeaths(session) }));
    publish();
    subscribe(onDeathsChanged(() => {
      timer ??= setTimeout(() => { timer = undefined; publish(); }, 100);
    }));
    subscribe(() => clearTimeout(timer));
    // Phones and proxies drop silent connections without telling anyone.
    const heartbeat = setInterval(() => run(() => send({ type: "heartbeat" })), 25_000);
    heartbeat.unref();
    subscribe(() => clearInterval(heartbeat));
  });

  app.post("/api/deaths/:accountId/read", { preHandler: [app.requireAuth, app.requireCsrf] }, async (req, reply) => {
    const { accountId } = req.params as { accountId: string };
    const body = readSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid request" });
    if (!(await hasAccountAccess(req.session!, accountId))) return reply.code(404).send({ error: "Account not found" });
    await markDeathsRead(req.session!.user.id, accountId, new Date(body.data.until));
    return reply.code(204).send();
  });
}
