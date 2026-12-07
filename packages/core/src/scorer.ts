/**
 * Deterministic 0–100 score, A–F grade, and pass/fail gate.
 */

import { SEVERITY_RANK, type Finding, type Grade, type Severity } from "./types.js";

interface Deduction {
  readonly perFinding: number;
  readonly cap: number;
}

const DEDUCTIONS: Readonly<Record<Severity, Deduction>> = Object.freeze({
  critical: { perFinding: 25, cap: 75 },
  high: { perFinding: 12, cap: 48 },
  medium: { perFinding: 5, cap: 20 },
  low: { perFinding: 2, cap: 10 },
  info: { perFinding: 0, cap: 0 },
});

export interface ScoreResult {
  readonly score: number;
  readonly grade: Grade;
  readonly passed: boolean;
}

/**
 * Starts at 100 and subtracts a capped deduction per severity. Any critical
 * finding caps the grade at D (or F when the score is below 45).
 * `passed` is false when any finding is at or above `failOn`. An unknown
 * `failOn` fails closed: every finding fails the gate.
 */
export function calculateScore(findings: readonly Finding[], failOn: Severity): ScoreResult {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) {
    if (Object.hasOwn(counts, finding.severity)) counts[finding.severity] += 1;
  }

  let deducted = 0;
  for (const severity of Object.keys(DEDUCTIONS) as Severity[]) {
    const { perFinding, cap } = DEDUCTIONS[severity];
    deducted += Math.min(counts[severity] * perFinding, cap);
  }
  const score = Math.max(0, Math.min(100, 100 - deducted));

  const threshold = Object.hasOwn(SEVERITY_RANK, failOn) ? SEVERITY_RANK[failOn] : SEVERITY_RANK.info;
  const passed = !findings.some(
    (finding) => Object.hasOwn(SEVERITY_RANK, finding.severity) && SEVERITY_RANK[finding.severity] >= threshold,
  );

  return { score, grade: gradeFor(score, counts.critical), passed };
}

function gradeFor(score: number, criticalCount: number): Grade {
  if (score < 45) return "F";
  if (criticalCount > 0) return "D";
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 65) return "C";
  return "D";
}
