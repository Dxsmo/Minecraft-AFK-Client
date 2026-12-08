import { expect, it } from "vitest";
import { PacketTrace } from "../../src/bedrock-bot/packetTrace.js";

it("summarises the last packets in both directions for a silent transport drop", () => {
  let now = 0;
  const trace = new PacketTrace(() => now, 3);
  trace.onReceived("text"); now = 1000; trace.onReceived("level_chunk"); trace.onSent("command_request");
  for (let i = 0; i < 5; i++) trace.onSent("player_auth_input");
  now = 12_000; trace.onReceived("network_stack_latency");
  now = 40_000;
  const line = trace.describe();
  expect(line).toContain("letztes Paket vom Server vor 28.0s (network_stack_latency)");
  expect(line).toContain("zuletzt empfangen: text (40.0s), level_chunk (39.0s)");
  expect(line).toContain("zuletzt gesendet: command_request (39.0s)");
  expect(line).toContain("player_auth_input×5");
});
