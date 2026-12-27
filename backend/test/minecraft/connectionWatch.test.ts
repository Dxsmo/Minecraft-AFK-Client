import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startConnectionWatch } from "../../src/mineflayer-bot/connectionWatch.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const socket = { bytesRead: 0 }, client = Object.assign(new EventEmitter(), { socket: undefined as typeof socket | undefined });
  const lost = vi.fn(), warn = vi.fn();
  const stop = startConnectionWatch({ _client: client } as never, lost, warn);
  const data = (handled = true) => { socket.bytesRead += 100; if (handled) client.emit("packet"); };
  return { socket, client, lost, warn, stop, data, connect: () => { client.socket = socket; } };
}

it("keeps a connection that sends any data, even without a single keep-alive packet", () => {
  const f = setup(); f.connect();
  for (let i = 0; i < 60; i++) { vi.advanceTimersByTime(20_000); f.data(); }
  expect(f.lost).not.toHaveBeenCalled();
  vi.advanceTimersByTime(55_000); expect(f.lost).not.toHaveBeenCalled();
  vi.advanceTimersByTime(15_000); expect(f.lost.mock.calls[0][0]).toContain("sent nothing for 60 seconds");
  f.stop(); f.lost.mockClear(); vi.advanceTimersByTime(300_000); expect(f.lost).not.toHaveBeenCalled();
});

it("does not count waiting for the Microsoft login", () => {
  const f = setup();
  vi.advanceTimersByTime(600_000); f.connect(); vi.advanceTimersByTime(50_000);
  expect(f.lost).not.toHaveBeenCalled(); f.stop();
});

it("reads what arrived during a pause of the host before it gives up", () => {
  const f = setup(); f.connect(); f.data(); vi.advanceTimersByTime(5_000);
  vi.setSystemTime(Date.now() + 90_000); // the process stood still
  vi.advanceTimersByTime(5_000);
  expect(f.lost).not.toHaveBeenCalled(); expect(f.warn.mock.calls).toEqual([[expect.stringContaining("stood still for 90 seconds")]]);
  f.data(); vi.advanceTimersByTime(50_000); expect(f.lost).not.toHaveBeenCalled();
  vi.advanceTimersByTime(20_000); expect(f.lost).toHaveBeenCalled(); f.stop();
});

it("tells apart a bot that no longer processes what it receives", () => {
  const f = setup(); f.connect(); f.data();
  for (let i = 0; i < 8; i++) { vi.advanceTimersByTime(10_000); f.data(false); }
  expect(f.lost.mock.calls[0]?.[0]).toContain("no longer processes"); f.stop();
});
