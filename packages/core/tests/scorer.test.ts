import { describe, expect, it } from "vitest";
import { calculateScore, type Finding, type Severity } from "../src/index.js";

function makeFinding(severity: Severity, index = 1): Finding {
  return {
    ruleId: `VD-TEST-${String(index).padStart(3, "0")}`,
    title: `Synthetic ${severity} finding`,
    severity,
    category: "secrets",
    file: `src/file-${index}.ts`,
    line: index,
    snippet: "const example = true;",
    why: "Test fixture",
    remediation: "Test fix",
  };
}

function makeFindings(severity: Severity, count: number): Finding[] {
  return Array.from({ length: count }, (_, idx) => makeFinding(severity, idx + 1));
}

describe("calculateScore", () => {
  it("returns 100, grade A, and passed=true when there are no findings", () => {
    expect(calculateScore([], "high")).toEqual({
      score: 100,
      grade: "A",
      passed: true,
    });
  });

  it("applies exact per-severity deductions and grade thresholds", () => {
    expect(calculateScore([makeFinding("info")], "high")).toEqual({ score: 100, grade: "A", passed: true });
    expect(calculateScore([makeFinding("low")], "high")).toEqual({ score: 98, grade: "A", passed: true });
    expect(calculateScore([makeFinding("medium")], "high")).toEqual({ score: 95, grade: "A", passed: true });
    expect(calculateScore([makeFinding("high")], "high")).toEqual({ score: 88, grade: "B", passed: false });
    expect(calculateScore([makeFinding("high"), makeFinding("medium"), makeFinding("low")], "high")).toEqual({
      score: 81,
      grade: "B",
      passed: false,
    });
    expect(calculateScore([...makeFindings("high", 2), makeFinding("medium")], "high")).toEqual({
      score: 71,
      grade: "C",
      passed: false,
    });
    expect(calculateScore([...makeFindings("high", 3), makeFinding("medium")], "high")).toEqual({
      score: 59,
      grade: "D",
      passed: false,
    });
  });

  it("caps deductions per severity and clamps the minimum score to 0", () => {
    expect(calculateScore(makeFindings("low", 10), "high")).toEqual({ score: 90, grade: "A", passed: true });
    expect(calculateScore(makeFindings("medium", 10), "high")).toEqual({ score: 80, grade: "B", passed: true });
    expect(calculateScore(makeFindings("high", 10), "high")).toEqual({ score: 52, grade: "D", passed: false });
    expect(calculateScore(makeFindings("critical", 5), "high")).toEqual({ score: 25, grade: "F", passed: false });

    const overloaded = [
      ...makeFindings("critical", 4),
      ...makeFindings("high", 5),
      ...makeFindings("medium", 5),
      ...makeFindings("low", 6),
    ];
    expect(calculateScore(overloaded, "high")).toEqual({ score: 0, grade: "F", passed: false });
  });

  it("caps the grade at D when at least one critical finding exists and score >= 45, and F below 45", () => {
    // Score is 75, which would be C without the critical cap.
    expect(calculateScore([makeFinding("critical")], "high")).toEqual({
      score: 75,
      grade: "D",
      passed: false,
    });

    // Score is 45 (exact boundary for D even with a critical finding).
    expect(calculateScore([makeFinding("critical"), ...makeFindings("medium", 4), ...makeFindings("low", 5)], "high")).toEqual({
      score: 45,
      grade: "D",
      passed: false,
    });

    // Score is 44 with a critical finding -> grade F.
    expect(
      calculateScore([makeFinding("critical"), ...makeFindings("high", 2), makeFinding("medium"), makeFinding("low")], "high"),
    ).toEqual({
      score: 44,
      grade: "F",
      passed: false,
    });

    // Score is 44 without criticals (3*12 + 4*5 = 56 deducted) -> grade F.
    expect(calculateScore([...makeFindings("high", 3), ...makeFindings("medium", 4)], "high")).toEqual({
      score: 44,
      grade: "F",
      passed: false,
    });

    // Score is 64 without criticals (3*12 = 36 deducted) -> grade D.
    expect(calculateScore(makeFindings("high", 3), "high")).toEqual({
      score: 64,
      grade: "D",
      passed: false,
    });
  });

  it("enforces failOn severity ordering and fails closed on unknown failOn", () => {
    expect(calculateScore([makeFinding("high")], "critical").passed).toBe(true);
    expect(calculateScore([makeFinding("critical")], "critical").passed).toBe(false);

    expect(calculateScore([makeFinding("medium")], "high").passed).toBe(true);
    expect(calculateScore([makeFinding("high")], "high").passed).toBe(false);

    expect(calculateScore([makeFinding("low")], "medium").passed).toBe(true);
    expect(calculateScore([makeFinding("medium")], "medium").passed).toBe(false);

    expect(calculateScore([makeFinding("info")], "low").passed).toBe(true);
    expect(calculateScore([makeFinding("low")], "low").passed).toBe(false);

    expect(calculateScore([makeFinding("info")], "info").passed).toBe(false);
    expect(calculateScore([], "info").passed).toBe(true);

    expect(calculateScore([makeFinding("info")], "invalid-level" as Severity).passed).toBe(false);
  });
});
