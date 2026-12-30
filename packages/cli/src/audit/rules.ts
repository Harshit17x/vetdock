import type { RuleCategory, Severity } from "@vetdock/core";

/** Checks that only `vetdock audit` runs: they read client configs on this machine, not project files. */
export interface AuditRuleInfo {
  readonly id: string;
  readonly title: string;
  readonly severity: Severity;
  readonly category: RuleCategory;
}

export const AUDIT_RULES: readonly AuditRuleInfo[] = [
  {
    id: "VD-MCP-007",
    title: "Risky MCP server launch config (plaintext keys, http://, curl | sh, privileged Docker, unpinned packages)",
    severity: "high",
    category: "mcp-supply-chain",
  },
  {
    id: "VD-MCP-008",
    title: "MCP server changed since it was approved with `vetdock audit --pin` (rug pull)",
    severity: "high",
    category: "mcp-supply-chain",
  },
];
