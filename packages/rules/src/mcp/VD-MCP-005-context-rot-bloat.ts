import type { Finding, Rule } from "@vetdock/core";
import { lineSnippet } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";
import { estimateFileContextRot } from "./context-rot-estimator.js";

const MAX_TOOL_COUNT_THRESHOLD = 15;
const HIGH_SEVERITY_TOKEN_THRESHOLD = 6000;

export const vdMcp005ContextRotBloat: Rule = {
  id: "VD-MCP-005",
  title: "MCP server tool schema bloat (Context Rot)",
  severity: "medium",
  category: "context-rot",
  modes: ["mcp"],
  fileTags: ["js-ts", "python", "mcp-manifest"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    const tokenThreshold = ctx.config.contextRotThresholdTokens;

    for (const file of ctx.files) {
      const estimate = estimateFileContextRot(file);
      if (!estimate.isMcpServer) continue;

      const exceedsTokens = estimate.estimatedTokens > tokenThreshold;
      const exceedsToolCount = estimate.toolCount > MAX_TOOL_COUNT_THRESHOLD;
      if (!exceedsTokens && !exceedsToolCount) continue;

      const severity = estimate.estimatedTokens > HIGH_SEVERITY_TOKEN_THRESHOLD ? "high" : "medium";
      const lineIdx = file.lines.findIndex((l) => /"tools"|\btools\b/.test(l));
      const line = estimate.firstToolLine ?? (lineIdx >= 0 ? lineIdx + 1 : 1);

      findings.push(
        createFinding(vdMcp005ContextRotBloat, {
          severity,
          file: file.path,
          line,
          snippet: lineSnippet(file, line),
          why: `MCP server registers ${estimate.toolCount} tools (~${estimate.estimatedTokens} prompt tokens per turn), exceeding budget (>${tokenThreshold} tokens or >${MAX_TOOL_COUNT_THRESHOLD} tools) and degrading model accuracy.`,
          remediation:
            "Split monolithic tool registries into focused servers, trim verbose schema descriptions, or lazy-load tools on demand instead of registering all tools eagerly.",
          meta: {
            toolCount: estimate.toolCount,
            estimatedTokens: estimate.estimatedTokens,
          },
        }),
      );
    }

    return findings;
  },
};
