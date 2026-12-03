import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { CLOSE, NikotinRelay, normalizeUuid, type JoinVerifier } from "../../src/nikotinsucht/relay.js";

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  closed?: { code?: number; reason?: string };
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code?: number, reason?: string) {
    if (this.readyState !== 1) return;
    this.readyState = 3; this.closed = { code, reason }; this.emit("close");
  }
  terminate() { this.close(1006); }
  ping() {}
  msg(obj: unknown) { this.emit("message", Buffer.from(JSON.stringify(obj)), false); }
  last(t: string) { return [...this.sent].reverse().find((m) => m.t === t); }
}

const ROOM = "a".repeat(64);
const U1 = "11111111111111111111111111111111";
const U2 = "22222222222222222222222222222222";
const tick = () => new Promise((r) => setImmediate(r));

let relay: NikotinRelay | undefined;
afterEach(() => relay?.close());

/** Verifier that accepts exactly the uuid registered for a name. */
function verifier(map: Record<string, string>): JoinVerifier {
  return async (name) => map[name] ?? null;
}

async function connect(r: NikotinRelay, uuid: string, name: string, room = ROOM, ip = "1.2.3.4") {
  const s = new FakeSocket();
  r.handle(s, ip);
  s.msg({ t: "hello", v: 1, room, uuid, name });
  expect(s.last("challenge")?.serverId).toMatch(/^[0-9a-f]{20}$/);
  s.msg({ t: "auth" });
  await tick(); await tick();
  return s;
}

describe("NikotinRelay", () => {
  it("verifies players and relays state and events within a room", async () => {
    relay = new NikotinRelay({ verify: verifier({ Alice: U1, Bob: U2 }), allowUnverified: false });
    const a = await connect(relay, U1, "Alice");
    expect(a.last("welcome")).toMatchObject({ verified: true, peers: [] });
    a.msg({ t: "state", d: { kind: 1, color: 0x8e44ff } });

    const b = await connect(relay, U2, "Bob");
    expect(b.last("welcome").peers).toEqual([{ uuid: U1, d: { kind: 1, color: 0x8e44ff } }]);

    b.msg({ t: "ev", d: { a: 3, v: 1200 } });
    expect(a.last("ev")).toEqual({ t: "ev", uuid: U2, d: { a: 3, v: 1200 } });
    expect(b.sent.filter((m) => m.t === "ev")).toHaveLength(0); // no echo

    b.close();
    expect(a.last("leave")).toEqual({ t: "leave", uuid: U2 });
  });

  it("keeps rooms separate", async () => {
    relay = new NikotinRelay({ verify: verifier({ Alice: U1, Bob: U2 }), allowUnverified: false });
    const a = await connect(relay, U1, "Alice", "a".repeat(64));
    const b = await connect(relay, U2, "Bob", "b".repeat(64));
    a.msg({ t: "ev", d: { x: 1 } });
    expect(b.last("ev")).toBeUndefined();
  });

  it("rejects players who fail the Mojang check unless unverified mode is on", async () => {
    relay = new NikotinRelay({ verify: verifier({}), allowUnverified: false });
    const s = await connect(relay, U1, "Mallory");
    expect(s.closed?.code).toBe(CLOSE.AUTH);
    relay.close();

    relay = new NikotinRelay({ verify: verifier({}), allowUnverified: true });
    const d = await connect(relay, U1, "Dev");
    expect(d.closed).toBeUndefined();
    expect(d.last("welcome")).toMatchObject({ verified: false });
  });

  it("rejects impersonation of another uuid", async () => {
    relay = new NikotinRelay({ verify: verifier({ Mallory: U2 }), allowUnverified: false });
    const s = await connect(relay, U1, "Mallory");
    expect(s.closed?.code).toBe(CLOSE.AUTH);
  });

  it("enforces protocol, payload and rate limits", async () => {
    relay = new NikotinRelay({ verify: verifier({ Alice: U1 }), allowUnverified: false, rateLimit: 5, maxPayloadBytes: 200 });
    const early = new FakeSocket();
    relay.handle(early, "9.9.9.9");
    early.msg({ t: "ev", d: {} });
    expect(early.closed?.code).toBe(CLOSE.PROTOCOL);

    const bad = new FakeSocket();
    relay.handle(bad, "9.9.9.8");
    bad.msg({ t: "hello", v: 1, room: "not-a-hash", uuid: U1, name: "Alice" });
    expect(bad.closed?.code).toBe(CLOSE.PROTOCOL);

    const big = await connect(relay, U1, "Alice");
    big.msg({ t: "state", d: { pad: "x".repeat(500) } });
    expect(big.closed?.code).toBe(CLOSE.PROTOCOL);

    const spam = await connect(relay, U1, "Alice", ROOM, "5.5.5.5");
    for (let i = 0; i < 10; i++) spam.msg({ t: "ping" });
    expect(spam.closed?.code).toBe(CLOSE.LIMIT);
  });

  it("limits connections per IP and replaces duplicate sessions", async () => {
    relay = new NikotinRelay({ verify: verifier({ Alice: U1 }), allowUnverified: false, maxPerIp: 2 });
    const first = await connect(relay, U1, "Alice", ROOM, "7.7.7.7");
    const second = await connect(relay, U1, "Alice", ROOM, "7.7.7.7");
    expect(first.closed?.code).toBe(CLOSE.REPLACED);
    expect(second.closed).toBeUndefined();
    const a = new FakeSocket(); relay.handle(a, "8.8.8.8");
    const b = new FakeSocket(); relay.handle(b, "8.8.8.8");
    const c = new FakeSocket(); relay.handle(c, "8.8.8.8");
    expect(c.closed?.code).toBe(CLOSE.LIMIT);
  });

  it("normalizes uuids", () => {
    expect(normalizeUuid("069A79F4-44E9-4726-A5BE-FCA90E38AAF5")).toBe("069a79f444e94726a5befca90e38aaf5");
    expect(normalizeUuid("nope")).toBeNull();
  });
});
