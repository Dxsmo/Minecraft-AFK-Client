import { describe, expect, it, vi } from "vitest";
import { chatText } from "../../src/mineflayer-bot/chatText.js";

describe("Minecraft console text", () => {
  it("retains translation rendering and its language fallback", () => {
    const toString = vi.fn(() => "<Steve> hello");
    expect(chatText({ json: { translate: "chat.type.text", with: ["Steve", "hello"] }, toString })).toBe("<Steve> hello");
    expect(toString).toHaveBeenCalledOnce();
  });

  it("keeps component order and numeric text without displaying hover contents", () => {
    expect(chatText({ json: [{ text: "§aBalance: ", extra: [{ text: 125 }] }, { text: "\0$", hoverEvent: { contents: { text: "+$9000" } } }],
      toString: () => "" })).toBe("Balance: 125$");
  });

  it("bounds deeply nested input without overflowing the call stack", () => {
    let json: unknown = { text: "end" };
    for (let index = 0; index < 20_000; index++) json = { text: "x", extra: [json] };
    expect(chatText({ json, toString: () => "truncated" })).toBe("x".repeat(4096));
  });
});
