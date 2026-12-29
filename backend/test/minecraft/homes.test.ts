import { describe, expect, it, vi } from "vitest";
import { HomesCollector } from "../../src/minecraft/homes.js";

describe("/homes answer", () => {
  it("collects the HugoSMP list, whatever else the server writes in between", () => {
    let now = 0; const found = vi.fn();
    const homes = new HomesCollector(found, 1500, () => now);
    homes.expect(10_000);
    const sale = "[HugoSMP] +$57 (Basis: $30, Bonus: +$27 durch 1.9x)";
    for (const line of ["[HugoSMP] Deine Homes:", sale, "– s", "– melon", sale, "– bamb"]) homes.line(line);
    now = 1499; homes.line(sale); expect(found).not.toHaveBeenCalled();
    now = 1500; homes.line(sale);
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
    let now = 0;
    const homes = new HomesCollector(found, 1500, () => now);
    homes.line("Homes: base, farm"); homes.line("– zwei worte"); now = 1500; homes.flushIfIdle();
    expect(found).toHaveBeenCalledExactlyOnceWith(["base", "farm"]);
  });
});
