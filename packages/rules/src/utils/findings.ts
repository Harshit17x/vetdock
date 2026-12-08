import type { Finding, FindingMeta, Rule, RuleCategory, Severity } from "@vetdock/core";

export interface FindingInput {
  readonly file: string;
  readonly line: number;
  readonly column?: number;
  readonly snippet: string;
  readonly why: string;
  readonly remediation: string;
  readonly title?: string;
  readonly severity?: Severity;
  readonly category?: RuleCategory;
  readonly meta?: FindingMeta;
}

export function createFinding(
  rule: Pick<Rule, "id" | "title" | "severity" | "category">,
  input: FindingInput,
): Finding {
  return {
    ruleId: rule.id,
    title: input.title ?? rule.title,
    severity: input.severity ?? rule.severity,
    category: input.category ?? rule.category,
    file: input.file,
    line: input.line,
    ...(input.column !== undefined ? { column: input.column } : {}),
    snippet: input.snippet,
    why: input.why,
    remediation: input.remediation,
    ...(input.meta ? { meta: input.meta } : {}),
  };
}
