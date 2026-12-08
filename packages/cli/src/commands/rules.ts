import pc from "picocolors";
import { BUILTIN_RULES } from "@vetdock/rules";
import type { CliIo } from "./scan.js";

export interface RulesCommandOptions {
  readonly json?: boolean;
  readonly color?: boolean;
}

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

export function runRulesCommand(options: RulesCommandOptions, io: CliIo): number {
  if (options.json) {
    const data = BUILTIN_RULES.map((rule) => ({
      id: rule.id,
      severity: rule.severity,
      category: rule.category,
      modes: rule.modes,
      fileTags: rule.fileTags,
      title: rule.title,
    }));
    io.stdout(JSON.stringify(data, null, 2));
    return 0;
  }

  const useColor =
    options.color !== false &&
    !(process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "") &&
    pc.isColorSupported;
  const c = pc.createColors(useColor);

  const lines: string[] = [];
  lines.push("");
  lines.push(
    `  ${c.bold(padRight("ID", 12))} ${c.bold(padRight("SEVERITY", 10))} ${c.bold(
      padRight("CATEGORY", 18),
    )} ${c.bold(padRight("MODES", 10))} ${c.bold("TITLE")}`,
  );
  lines.push(`  ${c.dim("─".repeat(92))}`);

  for (const rule of BUILTIN_RULES) {
    const sevText = padRight(rule.severity.toUpperCase(), 10);
    const sevColored =
      rule.severity === "critical"
        ? c.red(sevText)
        : rule.severity === "high"
          ? c.yellow(sevText)
          : rule.severity === "medium"
            ? c.cyan(sevText)
            : c.dim(sevText);

    lines.push(
      `  ${c.bold(padRight(rule.id, 12))} ${sevColored} ${padRight(rule.category, 18)} ${padRight(
        rule.modes.join(","),
        10,
      )} ${rule.title}`,
    );
  }
  lines.push("");
  io.stdout(lines.join("\n"));
  return 0;
}
