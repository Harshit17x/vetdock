import type { Finding, ScanResult } from "@vetdock/core";

/* eslint-disable no-control-regex */
const ANSI_SEQUENCE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])/g;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]+/g;
/* eslint-enable no-control-regex */
/** Bidi controls, zero-width characters and Unicode tags: invisible, and able to reorder or hide text. */
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

/**
 * Makes text from a scanned file safe to print on one line. File names, snippets
 * and server names come from code under review, which could otherwise clear the
 * screen, forge a "PASSED" line, or hide instructions from the reader.
 */
export function clean(text: string): string {
  return text.replace(ANSI_SEQUENCE_RE, "").replace(CONTROL_RE, " ").replace(INVISIBLE_RE, "");
}

export function cleanResult(result: ScanResult): ScanResult {
  return {
    ...result,
    target: clean(result.target),
    findings: result.findings.map(
      (f): Finding => ({
        ...f,
        title: clean(f.title),
        file: clean(f.file),
        snippet: clean(f.snippet),
        why: clean(f.why),
        remediation: clean(f.remediation),
      }),
    ),
    errors: result.errors.map((e) => ({ ruleId: clean(e.ruleId), message: clean(e.message) })),
  };
}
