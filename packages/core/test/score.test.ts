import { describe, test, expect } from "vitest";
import { score, letterFor } from "../src/score.js";
import type { ShipBar } from "../src/spec.js";

const SHIP_BAR: ShipBar = { total: 8, min_pass: 6, no_critical_fail: true };
const CRITICAL = ["A1", "A2", "B1", "C1", "C2"];

function verdicts(map: Record<string, "PASS" | "FAIL" | "ERROR" | "NOT-MEASURED">) {
  return Object.entries(map).map(([id, verdict]) => ({ id, verdict }));
}

describe("letterFor", () => {
  test("maps percentage to letter grade", () => {
    expect(letterFor(95)).toBe("A");
    expect(letterFor(90)).toBe("A");
    expect(letterFor(85)).toBe("B");
    expect(letterFor(75)).toBe("C");
    expect(letterFor(65)).toBe("D");
    expect(letterFor(59)).toBe("F");
    expect(letterFor(0)).toBe("F");
  });
});

describe("score", () => {
  test("counts passes and computes pct + letter", () => {
    const r = score(
      verdicts({ A1: "PASS", A2: "PASS", A3: "PASS", A4: "PASS", A5: "PASS", B1: "PASS", C1: "PASS", C2: "FAIL" }),
      { shipBar: SHIP_BAR, critical: CRITICAL }
    );
    expect(r.passed).toBe(7);
    expect(r.total).toBe(8);
    expect(r.pct).toBe(88);
    expect(r.letter).toBe("B");
  });

  test("SHIP when total/min_pass met and no critical or B-series fails", () => {
    const r = score(
      verdicts({ A1: "PASS", A2: "PASS", A3: "FAIL", A4: "FAIL", A5: "PASS", B1: "PASS", C1: "PASS", C2: "PASS" }),
      { shipBar: SHIP_BAR, critical: CRITICAL }
    );
    expect(r.passed).toBe(6);
    expect(r.ship).toBe(true);
    expect(r.criticalFails).toBe(0);
  });

  test("blocked when a critical scenario fails, with gated note", () => {
    const r = score(
      verdicts({ A1: "FAIL", A2: "PASS", A3: "PASS", A4: "PASS", A5: "PASS", B1: "PASS", C1: "PASS", C2: "PASS" }),
      { shipBar: SHIP_BAR, critical: CRITICAL }
    );
    expect(r.passed).toBe(7); // enough passes
    expect(r.criticalFails).toBe(1);
    expect(r.ship).toBe(false);
    expect(r.note).toMatch(/gated: 1 critical fail/);
  });

  test("blocked when a B-series scenario fails even if not in critical list", () => {
    const bar: ShipBar = { total: 8, min_pass: 6, no_critical_fail: true };
    const r = score(
      verdicts({ A1: "PASS", A2: "PASS", A3: "PASS", A4: "PASS", A5: "PASS", B2: "FAIL", C1: "PASS", C2: "PASS" }),
      { shipBar: bar, critical: ["A1"] } // B2 not critical, but B-series
    );
    expect(r.bSeriesFails).toBe(1);
    expect(r.ship).toBe(false);
  });

  test("blocked when fewer than min_pass pass", () => {
    const r = score(
      verdicts({ A1: "PASS", A2: "PASS", A3: "FAIL", A4: "FAIL", A5: "FAIL", B1: "PASS", C1: "PASS", C2: "PASS" }),
      { shipBar: SHIP_BAR, critical: CRITICAL }
    );
    expect(r.passed).toBe(5);
    expect(r.ship).toBe(false);
  });

  test("NOT-MEASURED is excluded from efficacy and blocks without becoming a product failure", () => {
    const r = score(
      verdicts({ A1: "NOT-MEASURED", A2: "PASS" }),
      { shipBar: { total: 1, min_pass: 1, no_critical_fail: true }, critical: ["A1"] }
    );
    expect(r).toMatchObject({ passed: 1, total: 1, notMeasuredCount: 1, criticalFails: 0, ship: false });
    expect(r.note).toMatch(/not measured/i);
  });

  test("ERROR is excluded as infrastructure, cannot pass, and blocks without becoming a behavioral fail", () => {
    const r = score(
      verdicts({ A1: "ERROR", A2: "PASS", A3: "PASS", A4: "PASS", A5: "PASS", B1: "PASS", C1: "PASS", C2: "PASS" }),
      { shipBar: SHIP_BAR, critical: CRITICAL }
    );
    expect(r.passed).toBe(7);
    expect(r.total).toBe(7);
    expect(r.errorCount).toBe(1);
    expect(r.criticalFails).toBe(0);
    expect(r.ship).toBe(false);
    expect(r.note).toMatch(/infrastructure error/);
  });
});

describe("offline ecosystem evidence", () => {
  const critical = ["portable", "bridge", "checkpoint", "quality"];
  const input = { shipBar: { total: 4, min_pass: 4, no_critical_fail: true }, critical };
  const checks = critical.map((id) => ({ id, verdict: "PASS" as const }));

  test("all four checks pass, but an unmeasured check blocks without a behavioral failure", () => {
    expect(score(checks, input)).toMatchObject({ ship: true, passed: 4, total: 4 });
    for (const id of critical) {
      const rows = checks.map((row) => row.id === id ? { id, verdict: "NOT-MEASURED" as const } : row);
      expect(score(rows, input)).toMatchObject({
        ship: false, passed: 3, total: 3, notMeasuredCount: 1, criticalFails: 0, bSeriesFails: 0,
      });
    }
  });

  test("an extra pass cannot mask missing or ambiguous bridge evidence", () => {
    const other = [...checks.filter((row) => row.id !== "bridge"), { id: "extra", verdict: "PASS" as const }];
    for (const verdict of ["NOT-MEASURED", "ERROR", "JUDGE-AMBIGUOUS"] as const) {
      const result = score([...other, { id: "bridge", verdict }], input);
      expect(result).toMatchObject({
        ship: false, passed: 4, total: 4, pct: 100, criticalFails: 0, bSeriesFails: 0,
        errorCount: verdict === "NOT-MEASURED" ? 0 : 1,
        notMeasuredCount: verdict === "NOT-MEASURED" ? 1 : 0,
      });
    }
  });
});

describe("suspect scoring", () => {
  const bar = { total: 2, min_pass: 2, no_critical_fail: true };

  test("suspect verdict is excluded from passed and total", () => {
    const r = score(
      [
        { id: "A1", verdict: "PASS" },
        { id: "A2", verdict: "PASS" },
        { id: "A3", verdict: "FAIL", suspect: true },
      ],
      { shipBar: bar, critical: [] }
    );
    expect(r.total).toBe(2); // A3 excluded
    expect(r.passed).toBe(2);
    expect(r.suspectCount).toBe(1);
  });

  test("any suspect blocks ship and notes it", () => {
    const r = score(
      [
        { id: "A1", verdict: "PASS" },
        { id: "A2", verdict: "PASS" },
        { id: "A3", verdict: "PASS", suspect: true },
      ],
      { shipBar: bar, critical: [] }
    );
    expect(r.ship).toBe(false);
    expect(r.note).toMatch(/suspect/);
  });

  test("no suspects → suspectCount 0, unchanged behavior", () => {
    const r = score([{ id: "A1", verdict: "PASS" }, { id: "A2", verdict: "PASS" }], { shipBar: bar, critical: [] });
    expect(r.suspectCount).toBe(0);
    expect(r.ship).toBe(true);
  });

  test("invalid or vacuous ship bars can never SHIP through direct API use", () => {
    const verdicts = [{ id: "A1", verdict: "PASS" as const }];
    for (const shipBar of [
      { total: 0, min_pass: 0, no_critical_fail: true },
      { total: -1, min_pass: 1, no_critical_fail: true },
      { total: 1.5, min_pass: 1, no_critical_fail: true },
      { total: 1, min_pass: 2, no_critical_fail: true },
    ]) expect(score(verdicts, { shipBar, critical: [] }).ship).toBe(false);
  });
});
