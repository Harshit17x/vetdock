import type { Finding, Rule, ScannedFile, Severity } from "@vetdock/core";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";

/*
 * Firebase Security Rules are the only thing between a public client SDK and the
 * database. "Test mode" rules (`if true`, or a `request.time < timestamp.date(...)`
 * expiry) leave every document readable and writable by anyone with the project's
 * public config, which ships in every web build.
 */

const RULES_FILE_RE = /(?:^|\/)(?:firestore|storage|database)?[\w.-]*\.rules$/i;
const RTDB_RULES_FILE_RE = /(?:^|\/)database\.rules\.json$/i;

/** `allow read, write: if true;`, `allow write;` (no condition), `allow create: if request.time < timestamp.date(2030, 1, 1);` */
const ALLOW_RE = /\ballow\s+([a-z, ]+?)\s*(?::\s*if\s+([^;]+?))?\s*;/gi;

const WRITE_OPS = new Set(["write", "create", "update", "delete"]);

function isOpenCondition(condition: string | undefined): "always" | "test-mode" | null {
  if (condition === undefined) return "always";
  const c = condition.replace(/\s+/g, " ").trim();
  if (/^true$/i.test(c)) return "always";
  if (/^request\.time\s*<\s*timestamp\.date\([^)]*\)$/i.test(c)) return "test-mode";
  return null;
}

function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) if (content.charCodeAt(i) === 10) line += 1;
  return line;
}

/** The innermost `match` path that encloses `index` (by brace depth). */
function enclosingMatch(content: string, index: number): string {
  const stack: string[] = [];
  const re = /match\s+(\S+)\s*\{|\{|\}/g;
  for (let m = re.exec(content); m && m.index < index; m = re.exec(content)) {
    if (m[1] !== undefined) stack.push(m[1]);
    else if (m[0] === "{") stack.push("");
    else stack.pop();
  }
  return [...stack].reverse().find((s) => s.length > 0) ?? "";
}

function analyzeRulesFile(file: ScannedFile): Finding[] {
  if (!/\bservice\s+(?:cloud\.firestore|firebase\.storage)\b/.test(file.content)) return [];
  const findings: Finding[] = [];
  for (const m of file.content.matchAll(ALLOW_RE)) {
    const ops = (m[1] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const open = isOpenCondition(m[2]);
    if (!open) continue;
    const writes = ops.some((op) => WRITE_OPS.has(op));
    const matchPath = enclosingMatch(file.content, m.index ?? 0);
    const wholeDatabase = /\{\w+=\*\*\}/.test(matchPath);
    // Public read of one named collection is a normal design choice; open writes, or reading everything, are not.
    if (!writes && !wholeDatabase) continue;
    // Public read of a whole Storage bucket is common for image hosting; a whole Firestore database is not.
    const storage = /\bservice\s+firebase\.storage\b/.test(file.content);
    const severity: Severity = writes ? "critical" : storage ? "medium" : "high";
    const line = lineAt(file.content, m.index ?? 0);
    findings.push(
      createFinding(vdApp007OpenFirebaseRules, {
        file: file.path,
        line,
        snippet: (file.lines[line - 1] ?? "").trim(),
        severity,
        why:
          open === "test-mode"
            ? `Firebase "test mode" rule on ${matchPath || "this path"} lets anyone ${ops.join("/")} until the expiry date, using only the public web config.`
            : `Rule on ${matchPath || "this path"} lets anyone ${ops.join("/")} with no sign-in check, using only the public web config.`,
        remediation:
          "Require a signed-in user and check ownership, e.g. `allow read, write: if request.auth != null && request.auth.uid == userId;`. Deploy with `firebase deploy --only firestore:rules`.",
      }),
    );
  }
  return findings;
}

function analyzeRealtimeDbRules(file: ScannedFile): Finding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return [];
  }
  const rules = (parsed as { rules?: Record<string, unknown> } | null)?.rules;
  if (!rules || typeof rules !== "object") return [];
  const findings: Finding[] = [];
  for (const key of [".write", ".read"] as const) {
    const value = rules[key];
    if (value !== true && value !== "true") continue;
    const idx = file.lines.findIndex((l) => l.includes(`"${key}"`));
    const line = idx === -1 ? 1 : idx + 1;
    findings.push(
      createFinding(vdApp007OpenFirebaseRules, {
        file: file.path,
        line,
        snippet: (file.lines[line - 1] ?? "").trim(),
        severity: key === ".write" ? "critical" : "high",
        why: `Realtime Database root "${key}": true lets anyone ${key === ".write" ? "overwrite or delete" : "download"} the entire database.`,
        remediation: 'Set root rules to false and grant access per path, e.g. `"$uid": { ".read": "auth.uid === $uid" }`.',
      }),
    );
  }
  return findings;
}

export const vdApp007OpenFirebaseRules: Rule = {
  id: "VD-APP-007",
  title: "Firebase security rules allow public read/write (test mode left on)",
  severity: "critical",
  category: "auth-rls",
  modes: ["app"],
  fileTags: ["any"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const file of ctx.files) {
      if (isTestOrFixturePath(file.path)) continue;
      if (RULES_FILE_RE.test(file.path)) findings.push(...analyzeRulesFile(file));
      else if (RTDB_RULES_FILE_RE.test(file.path)) findings.push(...analyzeRealtimeDbRules(file));
    }
    return findings;
  },
};
