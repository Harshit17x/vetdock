import type { Finding, ScanResult } from "@vetdock/core";

export function formatFixPrompt(result: ScanResult): string {
  const lines: string[] = [];
  lines.push("# VetDock Fix Checklist");
  lines.push("");
  lines.push(
    `Target: \`${result.target}\` | Mode: \`${result.mode}\` | Grade: **${result.grade}** (${result.score}/100) | Findings: **${result.findings.length}**`,
  );
  lines.push("");

  if (result.findings.length === 0) {
    lines.push("No findings to fix. All VetDock checks passed.");
    return lines.join("\n");
  }

  lines.push(
    "Work through the checklist below file by file. Fix every item carefully without disabling rules or bypassing authentication/validation.",
  );
  lines.push("");

  if (result.contextRot && result.contextRot.status !== "lean") {
    lines.push(
      `> **Context Rot (${result.contextRot.status.toUpperCase()}):** ${result.contextRot.totalTools} MCP tools across ${result.contextRot.serverCount} server(s) add ~${result.contextRot.estimatedSchemaTokens} prompt tokens per turn. Consider splitting servers or shortening schemas.`,
    );
    lines.push("");
  }

  const byFile = new Map<string, Finding[]>();
  for (const finding of result.findings) {
    const existing = byFile.get(finding.file);
    if (existing) existing.push(finding);
    else byFile.set(finding.file, [finding]);
  }

  for (const [file, items] of byFile) {
    lines.push(`## \`${file}\``);
    lines.push("");

    for (const item of items) {
      lines.push(
        `- [ ] **${item.ruleId}** (${item.severity.toUpperCase()}) — Line ${item.line}: ${item.title}`,
      );
      if (item.snippet) {
        lines.push("  ```text");
        lines.push(`  ${item.snippet}`);
        lines.push("  ```");
      }
      lines.push(`  - **Why:** ${item.why}`);
      lines.push(`  - **Fix:** ${item.remediation}`);
      lines.push("");
    }
  }

  return lines.join("\n");
}
