import { describe, expect, it, vi } from "vitest";
import { HomesCollector } from "../../src/minecraft/homes.js";

describe("/homes answer", () => {
  it("collects the HugoSMP list and ends it at the next unrelated line", () => {
    let now = 0; const found = vi.fn();
    const homes = new HomesCollector(found, 1500, () => now);
    for (const line of ["[HugoSMP] Deine Homes:", "– s", "– melon", "– bamb"]) homes.line(line);
    expect(found).not.toHaveBeenCalled();
    homes.line("[HugoSMP] +$57 (Basis: $30, Bonus: +$27 durch 1.9x)");
    expect(found).toHaveBeenCalledExactlyOnceWith(["s", "melon", "bamb"]);
  });

  it("finishes after a quiet period, ignores lines without a header and reports an empty list", () => {
    let now = 0; const found = vi.fn();
    const homes = new HomesCollector(found, 1500, () => now);
    homes.line("– nichts"); expect(homes.collecting).toBe(false);
    homes.line("Deine Homes:"); homes.line("- farm"); now = 1600; homes.flushIfIdle();
    expect(found).toHaveBeenLastCalledWith(["farm"]);
    homes.line("[HugoSMP] Du hast keine Homes gesetzt.");
    expect(found).toHaveBeenLastCalledWith([]);
  });

  it("reads a list on the header line and rejects names with spaces", () => {
    const found = vi.fn();
    const homes = new HomesCollector(found);
    homes.line("Homes: base, farm"); homes.line("– zwei worte"); 
    expect(found).toHaveBeenCalledExactlyOnceWith(["base", "farm"]);
  });
});
