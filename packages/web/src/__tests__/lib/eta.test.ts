import { describe, test, expect, vi } from "vitest";
import { computeEtaSec, formatEtaSec } from "../../lib/eta.ts";

describe("computeEtaSec", () => {
  const nowMs = 1_000_000;

  test("returns undefined when phaseStartedAtMs is missing", () => {
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: null, current: 5, total: 10 })).toBeUndefined();
    expect(computeEtaSec({ nowMs, current: 5, total: 10 } as never)).toBeUndefined();
  });

  test("returns undefined when current is 0 or negative", () => {
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: 0, total: 10 })).toBeUndefined();
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: -1, total: 10 })).toBeUndefined();
  });

  test("returns undefined when total is missing or non-finite", () => {
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: 5, total: null })).toBeUndefined();
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: 5, total: Number.NaN })).toBeUndefined();
  });

  test("returns 0 when current has reached total", () => {
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: 10, total: 10 })).toBe(0);
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: 900_000, current: 12, total: 10 })).toBe(0);
  });

  test("returns undefined before any time has elapsed in the phase", () => {
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: nowMs, current: 5, total: 10 })).toBeUndefined();
    expect(computeEtaSec({ nowMs, phaseStartedAtMs: nowMs + 1_000, current: 5, total: 10 })).toBeUndefined();
  });

  test("computes ((now-start)/current)*(total-current) in seconds", () => {
    // elapsed 100s for 50 items → 2s/item; 150 remaining → 300s
    const args = { nowMs, phaseStartedAtMs: nowMs - 100_000, current: 50, total: 200 };
    expect(computeEtaSec(args)).toBe(300);
  });

  test("rounds to whole seconds", () => {
    // elapsed 10s for 3 items → 3.333s/item; 2 remaining → 6.666s → 7
    const args = { nowMs, phaseStartedAtMs: nowMs - 10_000, current: 3, total: 5 };
    expect(computeEtaSec(args)).toBe(7);
  });

  test("defaults now to Date.now() when nowMs is omitted", () => {
    const fixedNow = 1_000_000_000;
    const spy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    const sec = computeEtaSec({ phaseStartedAtMs: fixedNow - 60_000, current: 30, total: 60 });
    expect(sec).toBe(60);
    spy.mockRestore();
  });
});

describe("formatEtaSec", () => {
  test("returns null for unknown/invalid values", () => {
    expect(formatEtaSec(undefined)).toBeNull();
    expect(formatEtaSec(null)).toBeNull();
    expect(formatEtaSec(Number.NaN)).toBeNull();
    expect(formatEtaSec(-5)).toBeNull();
  });

  test("formats sub-minute as seconds", () => {
    expect(formatEtaSec(0)).toBe("1s");
    expect(formatEtaSec(42)).toBe("42s");
    expect(formatEtaSec(1.4)).toBe("1s");
  });

  test("formats minutes", () => {
    expect(formatEtaSec(60)).toBe("1 min");
    expect(formatEtaSec(120)).toBe("2 min");
    expect(formatEtaSec(754)).toBe("13 min");
  });

  test("formats hours with leftover minutes", () => {
    expect(formatEtaSec(3600)).toBe("1h 0m");
    expect(formatEtaSec(4500)).toBe("1h 15m");
  });
});
