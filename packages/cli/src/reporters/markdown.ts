import { cleanResult } from "./sanitize.js";
import { SEVERITIES, type ScanResult, type Severity } from "@vetdock/core";

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function formatMarkdownReport(raw: ScanResult): string {
  const result = cleanResult(raw);
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of result.findings) {
    counts[f.severity] += 1;
  }

  const statusText = result.passed ? "PASSED" : "BLOCKED";
  const lines: string[] = [];

  lines.push(`## VetDock Security Report — ${statusText}`);
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| :--- | :--- |");
  lines.push(`| **Target** | \`${result.target}\` |`);
  lines.push(`| **Grade / Score** | **${result.grade}** (${result.score}/100) |`);
  lines.push(`| **Mode** | \`${result.mode}\` |`);
  lines.push(`| **Files Scanned** | ${result.filesScanned} (${result.durationMs}ms) |`);
  lines.push(
    `| **Findings** | ${SEVERITIES.map((s) => `${s}: ${counts[s]}`).join(" · ")} |`,
  );
  if (result.contextRot && result.contextRot.serverCount > 0) {
    lines.push(
      `| **Context Rot** | **${result.contextRot.status.toUpperCase()}** (${result.contextRot.totalTools} tools, ~${result.contextRot.estimatedSchemaTokens} tokens/turn) |`,
    );
  }
  lines.push("");

  if (result.findings.length === 0) {
    lines.push("No security issues detected.");
    return lines.join("\n");
  }

  for (const f of result.findings) {
    lines.push("<details>");
    lines.push(
      `<summary><strong>[${f.severity.toUpperCase()}] ${f.ruleId}</strong> — ${escapeHtml(f.title)} (<code>${escapeHtml(f.file)}:${f.line}</code>)</summary>`,
    );
    lines.push("");
    if (f.snippet) {
      lines.push("```text");
      lines.push(f.snippet.replace(/`{3,}/g, "'''"));
      lines.push("```");
    }
    lines.push(`- **Why:** ${f.why}`);
    lines.push(`- **Remediation:** ${f.remediation}`);
    lines.push("</details>");
    lines.push("");
  }

  return lines.join("\n");
}
