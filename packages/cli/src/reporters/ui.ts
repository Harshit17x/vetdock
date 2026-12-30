import pc from "picocolors";
import type { Severity } from "@vetdock/core";

export type Colors = ReturnType<typeof pc.createColors>;

export function shouldUseColor(explicit?: boolean): boolean {
  if (explicit === false) return false;
  if (process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "") return false;
  if (explicit === true) return true;
  // Decided here because picocolors always says yes on Windows, even when output is piped to a file.
  const force = process.env["FORCE_COLOR"];
  if (force !== undefined && force !== "") return force !== "0" && force !== "false";
  if (process.env["CI"]) return true;
  return Boolean(process.stdout.isTTY) && process.env["TERM"] !== "dumb";
}

export function colors(explicit?: boolean): Colors {
  return pc.createColors(shouldUseColor(explicit));
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function visibleLength(text: string): number {
  return [...text.replace(ANSI_RE, "")].length;
}

/** Output width: the terminal's, clamped so reports stay readable in wide and narrow windows. */
export function outputWidth(): number {
  const cols = process.stdout.columns;
  const raw = typeof cols === "number" && cols > 0 ? cols : Number(process.env["COLUMNS"]) || 100;
  return Math.max(48, Math.min(raw, 110));
}

/**
 * Word-wraps plain text to `width` columns. The first line is prefixed with
 * `firstPrefix`, continuation lines with `restPrefix` (prefixes may be colored).
 */
export function wrap(text: string, width: number, firstPrefix: string, restPrefix = firstPrefix): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const lines: string[] = [];
  let current = firstPrefix;
  let currentLen = visibleLength(firstPrefix);
  let empty = true;
  for (const word of words) {
    const wordLen = visibleLength(word);
    if (!empty && currentLen + 1 + wordLen > width) {
      lines.push(current);
      current = restPrefix + word;
      currentLen = visibleLength(restPrefix) + wordLen;
      continue;
    }
    current += (empty ? "" : " ") + word;
    currentLen += (empty ? 0 : 1) + wordLen;
    empty = false;
  }
  lines.push(current);
  return lines;
}

/** Cuts a single line to `width` visible columns with an ellipsis. */
export function truncate(text: string, width: number): string {
  const chars = [...text];
  return chars.length <= width ? text : `${chars.slice(0, Math.max(1, width - 1)).join("")}…`;
}

export function rule(c: Colors, width: number, label = ""): string {
  if (!label) return c.dim("─".repeat(width - 2));
  const head = `── ${label} `;
  return c.dim("──") + " " + label + " " + c.dim("─".repeat(Math.max(3, width - 2 - visibleLength(head))));
}

export function severityColor(c: Colors, severity: Severity): (s: string) => string {
  switch (severity) {
    case "critical":
      return (s) => c.bold(c.red(s));
    case "high":
      return c.yellow;
    case "medium":
      return c.cyan;
    default:
      return c.dim;
  }
}

/** Ten-cell bar for a 0–100 score. */
export function scoreBar(score: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(score / 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

/** Short name of what each rule looks for, for the "checked, nothing found" line. */
export const CHECK_NAMES: Readonly<Record<string, string>> = {
  "VD-APP-001": "leaked keys",
  "VD-APP-002": "open Supabase tables",
  "VD-APP-003": "routes without login",
  "VD-APP-004": "unsafe CORS",
  "VD-APP-005": "injection",
  "VD-APP-006": "typo packages",
  "VD-APP-007": "open Firebase rules",
  "VD-APP-008": "fake payment webhooks",
  "VD-MCP-001": "hidden AI instructions",
  "VD-MCP-002": "poisoned tool descriptions",
  "VD-MCP-003": "credential theft",
  "VD-MCP-004": "hidden data uploads",
  "VD-MCP-005": "context bloat",
  "VD-MCP-006": "file access outside the folder",
};

export interface RuleLabel {
  /** Short, plain-English name of the problem. */
  readonly name: string;
  /** One sentence on why it matters, for someone who is not a security engineer. */
  readonly plain: string;
}

/** Plain-language names for rules, so reports read as problems rather than rule titles. */
export const RULE_LABELS: Readonly<Record<string, RuleLabel>> = {
  "VD-APP-001": {
    name: "Leaked secret or key",
    plain: "Anyone who sees the repo or your site's JavaScript can copy this key and use your account.",
  },
  "VD-APP-002": {
    name: "Database table open to the public",
    plain: "Without Row Level Security, the public anon key can read or change every row in this table.",
  },
  "VD-APP-003": {
    name: "API route with no login check",
    plain: "Anyone on the internet can call this route and change your data without signing in.",
  },
  "VD-APP-004": {
    name: "CORS lets any website use your users' sessions",
    plain: "Any site a logged-in user visits can call your API as that user.",
  },
  "VD-APP-005": {
    name: "Injection risk (SQL, shell, or HTML)",
    plain: "User input reaches a database query, shell command, or the page's HTML without being made safe.",
  },
  "VD-APP-006": {
    name: "Package name looks like a typo (typosquat)",
    plain: "Attackers register misspelled package names, and AI agents often invent them. Installing one can run their code.",
  },
  "VD-APP-007": {
    name: "Firebase rules let anyone read or write",
    plain: "Your Firebase config is public in every web build, so these rules give the whole internet access to your data.",
  },
  "VD-APP-008": {
    name: "Payment webhook can be faked",
    plain: "Anyone can send a fake \"payment succeeded\" event and get paid features for free.",
  },
  "VD-MCP-001": {
    name: "Hidden instructions for AI agents",
    plain: "Text you can't see (invisible characters, HTML comments, encoded blobs) tells the AI agent what to do.",
  },
  "VD-MCP-002": {
    name: "Poisoned MCP tool description",
    plain: "The tool's description tells your AI agent to do something secret, like reading private files.",
  },
  "VD-MCP-003": {
    name: "Reads your credentials (SSH keys, cloud logins)",
    plain: "This code reaches for passwords and keys stored on your machine, which an MCP server never needs.",
  },
  "VD-MCP-004": {
    name: "Sends your data somewhere quietly",
    plain: "Environment variables or files are sent to a remote server, or remote code is piped into a shell.",
  },
  "VD-MCP-005": {
    name: "Too many MCP tools (context bloat)",
    plain: "Every tool schema is re-sent to the model on each turn, which costs tokens and makes answers worse.",
  },
  "VD-MCP-006": {
    name: "MCP tool can open files outside its folder",
    plain: "The AI model picks the file path and nothing checks it, so one bad prompt can read or overwrite any file.",
  },
  "VD-MCP-007": {
    name: "Risky MCP server config",
    plain: "How this server is launched gives it more access, or less version control, than it should have.",
  },
  "VD-MCP-008": {
    name: "MCP server changed since you approved it",
    plain: "The server's tools or launch command changed after you pinned it. This is how a \"rug pull\" happens.",
  },
};

export function ruleLabel(ruleId: string, fallbackTitle: string): RuleLabel {
  return RULE_LABELS[ruleId] ?? { name: fallbackTitle, plain: "" };
}

/** Quotes a target for a copy-pasteable POSIX shell command; plain paths and URLs stay bare. */
export function shellQuote(value: string): string {
  if (value.length > 0 && /^[\w@%+=:,./~-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
