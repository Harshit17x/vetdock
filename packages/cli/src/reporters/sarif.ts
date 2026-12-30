import type { Rule, ScanResult, Severity } from "@vetdock/core";

type SarifLevel = "error" | "warning" | "note";

function toSarifLevel(severity: Severity): SarifLevel {
  switch (severity) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    case "low":
    case "info":
      return "note";
  }
}

function toSecurityScore(severity: Severity): string {
  switch (severity) {
    case "critical":
      return "9.5";
    case "high":
      return "8.0";
    case "medium":
      return "5.5";
    case "low":
      return "3.0";
    case "info":
      return "1.0";
  }
}

export function formatSarifReport(result: ScanResult, rules: readonly Pick<Rule, "id" | "title" | "severity" | "category">[]): string {
  const ruleMap = new Map<string, Pick<Rule, "id" | "title" | "severity" | "category">>();
  for (const rule of rules) {
    ruleMap.set(rule.id, rule);
  }

  const usedRuleIds = new Set<string>(result.findings.map((f) => f.ruleId));
  const driverRules = [...usedRuleIds].map((id) => {
    const def = ruleMap.get(id);
    const sev = def?.severity ?? "high";
    return {
      id,
      name: id,
      shortDescription: { text: def?.title ?? id },
      defaultConfiguration: { level: toSarifLevel(sev) },
      properties: {
        category: def?.category ?? "security",
        "security-severity": toSecurityScore(sev),
      },
    };
  });

  const sarifResults = result.findings.map((finding) => ({
    ruleId: finding.ruleId,
    level: toSarifLevel(finding.severity),
    message: {
      text: `${finding.title}. ${finding.why} Remediation: ${finding.remediation}`,
    },
    locations: [
      {
        physicalLocation: {
          artifactLocation: {
            uri: finding.file,
            uriBaseId: "%SRCROOT%",
          },
          region: {
            startLine: Math.max(1, finding.line),
            ...(finding.column !== undefined ? { startColumn: Math.max(1, finding.column) } : {}),
            ...(finding.snippet ? { snippet: { text: finding.snippet } } : {}),
          },
        },
      },
    ],
    properties: {
      vetdockSeverity: finding.severity,
      category: finding.category,
      ...(finding.meta ? { meta: finding.meta } : {}),
    },
  }));

  const sarif = {
    $schema: "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "VetDock",
            version: result.version,
            informationUri: "https://github.com/vetdock/vetdock",
            rules: driverRules,
          },
        },
        results: sarifResults,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
