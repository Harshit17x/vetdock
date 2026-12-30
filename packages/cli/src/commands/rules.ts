import { BUILTIN_RULES } from "@vetdock/rules";
import { AUDIT_RULES } from "../audit/rules.js";
import { colors, outputWidth, ruleLabel, severityColor, wrap } from "../reporters/ui.js";
import type { CliIo } from "./scan.js";

export interface RulesCommandOptions {
  readonly json?: boolean;
  readonly color?: boolean;
}

export function runRulesCommand(options: RulesCommandOptions, io: CliIo): number {
  if (options.json) {
    const data = [
      ...BUILTIN_RULES.map((rule) => ({
        id: rule.id,
        severity: rule.severity,
        category: rule.category,
        modes: rule.modes,
        fileTags: rule.fileTags,
        title: rule.title,
        commands: ["scan", "inspect"],
      })),
      ...AUDIT_RULES.map((rule) => ({ ...rule, modes: ["mcp"], fileTags: [], commands: ["audit"] })),
    ];
    io.stdout(JSON.stringify(data, null, 2));
    return 0;
  }

  const c = colors(options.color);
  const width = outputWidth();
  const lines: string[] = [""];
  const section = (heading: string, rules: ReadonlyArray<{ id: string; severity: (typeof AUDIT_RULES)[number]["severity"]; title: string }>): void => {
    lines.push(`  ${c.bold(heading)}`, "");
    for (const rule of rules) {
      const label = ruleLabel(rule.id, rule.title);
      lines.push(`  ${c.bold(rule.id)}  ${severityColor(c, rule.severity)(rule.severity.padEnd(8))}  ${c.bold(label.name)}`);
      if (label.plain) lines.push(...wrap(label.plain, width, " ".repeat(24)).map((l) => c.dim(l)));
    }
    lines.push("");
  };
  section("Your app", BUILTIN_RULES.filter((r) => r.id.startsWith("VD-APP-")));
  section("MCP servers, agent skills and plugins", BUILTIN_RULES.filter((r) => r.id.startsWith("VD-MCP-")));
  section("MCP servers set up on this machine (vetdock audit)", AUDIT_RULES);
  lines.push(c.dim("  Run one rule: npx vetdock scan . --rule VD-APP-001"), "");
  io.stdout(lines.join("\n"));
  return 0;
}
