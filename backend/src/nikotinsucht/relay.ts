import { randomBytes } from "node:crypto";

/**
 * Presence relay for the "Desmos Nikotinsucht" Minecraft mod.
 *
 * Players running the mod connect here so they can see each other's vape /
 * cigarette (colour, puffs, smoke tricks) on any server, even vanilla ones.
 * Players are grouped into rooms by a SHA-256 hash of the Minecraft server
 * address (computed client-side, so this service never learns the address).
 *
 * Identity is proven the same way a Minecraft server does it: the relay hands
 * out a random serverId, the client calls Mojang's joinServer with it, and the
 * relay confirms via sessionserver "hasJoined". Payloads are opaque, small JSON
 * objects that are only forwarded to the other members of the same room.
 */

export interface RelaySocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): unknown;
  on(event: "close" | "pong", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/** Returns the dash-less profile id when `name` really joined with `serverId`, else null. */
export type JoinVerifier = (name: string, serverId: string) => Promise<string | null>;

export interface RelayOptions {
  verify: JoinVerifier;
  /** Accept clients whose Mojang check failed (offline/dev accounts). Off in production. */
  allowUnverified: boolean;
  maxPerIp?: number;
  maxPerRoom?: number;
  maxTotal?: number;
  helloTimeoutMs?: number;
  heartbeatMs?: number;
  /** Messages allowed per connection within `rateWindowMs`. */
  rateLimit?: number;
  rateWindowMs?: number;
  maxPayloadBytes?: number;
}

interface Peer {
  socket: RelaySocket;
  ip: string;
  room?: string;
  uuid?: string;
  name?: string;
  verified: boolean;
  ready: boolean;
  state?: unknown;
  alive: boolean;
  messages: number;
  windowStart: number;
}

const ROOM_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{32}$/;
const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;

export const CLOSE = {
  PROTOCOL: 4400,
  AUTH: 4401,
  LIMIT: 4429,
  REPLACED: 4409,
  TIMEOUT: 4408,
  FULL: 4503,
} as const;

export function normalizeUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const u = value.replace(/-/g, "").toLowerCase();
  return UUID_RE.test(u) ? u : null;
}

/** Default verifier against Mojang's session server (same check a Minecraft server performs). */
export const mojangVerifier: JoinVerifier = async (name, serverId) => {
  const url = `https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${encodeURIComponent(name)}&serverId=${encodeURIComponent(serverId)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) return null;
    const body = await res.json() as { id?: unknown };
    return normalizeUuid(body.id);
  } catch {
    return null;
  }
};

export class NikotinRelay {
  private readonly peers = new Set<Peer>();
  private readonly rooms = new Map<string, Map<string, Peer>>();
  private readonly perIp = new Map<string, number>();
  private readonly opts: Required<RelayOptions>;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(options: RelayOptions) {
    this.opts = {
      maxPerIp: 6,
      maxPerRoom: 300,
      maxTotal: 2000,
      helloTimeoutMs: 15_000,
      heartbeatMs: 25_000,
      rateLimit: 60,
      rateWindowMs: 10_000,
      maxPayloadBytes: 2048,
      ...options,
    };
    this.timer = setInterval(() => this.heartbeat(), this.opts.heartbeatMs);
    this.timer.unref?.();
  }

  stats() {
    return { connections: this.peers.size, rooms: this.rooms.size };
  }

  close() {
    clearInterval(this.timer);
    for (const p of this.peers) p.socket.terminate();
  }

  handle(socket: RelaySocket, ip: string) {
    if (this.peers.size >= this.opts.maxTotal) { socket.close(CLOSE.FULL, "Relay full"); return; }
    const count = this.perIp.get(ip) ?? 0;
    if (count >= this.opts.maxPerIp) { socket.close(CLOSE.LIMIT, "Too many connections"); return; }
    this.perIp.set(ip, count + 1);

    const peer: Peer = { socket, ip, verified: false, ready: false, alive: true, messages: 0, windowStart: Date.now() };
    this.peers.add(peer);
    let challenge: string | null = null;
    let verifying = false;

    const helloTimer = setTimeout(() => { if (!peer.ready) socket.close(CLOSE.TIMEOUT, "Handshake timeout"); }, this.opts.helloTimeoutMs);
    helloTimer.unref?.();

    socket.on("pong", () => { peer.alive = true; });
    socket.on("error", () => { /* close follows */ });
    socket.on("close", () => {
      clearTimeout(helloTimer);
      this.remove(peer);
    });

    socket.on("message", (raw, isBinary) => {
      const now = Date.now();
      if (now - peer.windowStart > this.opts.rateWindowMs) { peer.messages = 0; peer.windowStart = now; }
      if (++peer.messages > this.opts.rateLimit) { socket.close(CLOSE.LIMIT, "Rate limit"); return; }
      const text = isBinary ? null : rawToString(raw);
      if (text === null || Buffer.byteLength(text) > this.opts.maxPayloadBytes) { socket.close(CLOSE.PROTOCOL, "Bad frame"); return; }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        msg = parsed as Record<string, unknown>;
      } catch { socket.close(CLOSE.PROTOCOL, "Bad JSON"); return; }

      switch (msg.t) {
        case "hello": {
          if (peer.room || challenge) { socket.close(CLOSE.PROTOCOL, "Duplicate hello"); return; }
          const uuid = normalizeUuid(msg.uuid);
          const room = typeof msg.room === "string" && ROOM_RE.test(msg.room) ? msg.room : null;
          const name = typeof msg.name === "string" && NAME_RE.test(msg.name) ? msg.name : null;
          if (msg.v !== 1 || !uuid || !room || !name) { socket.close(CLOSE.PROTOCOL, "Bad hello"); return; }
          peer.uuid = uuid; peer.name = name; peer.room = room;
          challenge = randomBytes(10).toString("hex");
          this.send(peer, { t: "challenge", serverId: challenge });
          return;
        }
        case "auth": {
          if (!challenge || peer.ready || verifying) { socket.close(CLOSE.PROTOCOL, "Unexpected auth"); return; }
          verifying = true;
          void this.opts.verify(peer.name!, challenge).then((id) => {
            if (socket.readyState !== socket.OPEN) return;
            const ok = id === peer.uuid;
            if (!ok && !this.opts.allowUnverified) { socket.close(CLOSE.AUTH, "Not verified"); return; }
            peer.verified = ok;
            this.join(peer);
          });
          return;
        }
        case "state":
        case "ev": {
          if (!peer.ready) { socket.close(CLOSE.PROTOCOL, "Not joined"); return; }
          if (!msg.d || typeof msg.d !== "object" || Array.isArray(msg.d)) { socket.close(CLOSE.PROTOCOL, "Bad payload"); return; }
          if (msg.t === "state") peer.state = msg.d;
          this.broadcast(peer, { t: msg.t, uuid: peer.uuid, d: msg.d });
          return;
        }
        case "ping":
          this.send(peer, { t: "pong" });
          return;
        default:
          socket.close(CLOSE.PROTOCOL, "Unknown message");
      }
    });
  }

  private join(peer: Peer) {
    const room = peer.room!;
    let members = this.rooms.get(room);
    if (!members) { members = new Map(); this.rooms.set(room, members); }
    const old = members.get(peer.uuid!);
    if (old && old !== peer) {
      members.delete(peer.uuid!);
      old.room = undefined;
      old.socket.close(CLOSE.REPLACED, "Connected elsewhere");
    }
    if (members.size >= this.opts.maxPerRoom) { peer.socket.close(CLOSE.FULL, "Room full"); return; }
    members.set(peer.uuid!, peer);
    peer.ready = true;
    const peers = [...members.values()]
      .filter((p) => p !== peer && p.state !== undefined)
      .map((p) => ({ uuid: p.uuid, d: p.state }));
    this.send(peer, { t: "welcome", verified: peer.verified, peers });
  }

  private remove(peer: Peer) {
    if (!this.peers.delete(peer)) return;
    const n = (this.perIp.get(peer.ip) ?? 1) - 1;
    if (n <= 0) this.perIp.delete(peer.ip); else this.perIp.set(peer.ip, n);
    if (!peer.room || !peer.uuid) return;
    const members = this.rooms.get(peer.room);
    if (members?.get(peer.uuid) === peer) {
      members.delete(peer.uuid);
      if (peer.ready) this.broadcast(peer, { t: "leave", uuid: peer.uuid });
      if (members.size === 0) this.rooms.delete(peer.room);
    }
  }

  private broadcast(from: Peer, message: unknown) {
    const members = from.room ? this.rooms.get(from.room) : undefined;
    if (!members) return;
    const data = JSON.stringify(message);
    for (const p of members.values()) {
      if (p !== from && p.ready && p.socket.readyState === p.socket.OPEN) p.socket.send(data);
    }
  }

  private send(peer: Peer, message: unknown) {
    if (peer.socket.readyState === peer.socket.OPEN) peer.socket.send(JSON.stringify(message));
  }

  private heartbeat() {
    for (const p of this.peers) {
      if (!p.alive) { p.socket.terminate(); continue; }
      p.alive = false;
      try { p.socket.ping(); } catch { /* ignore */ }
    }
  }
}

function rawToString(raw: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}
