import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import { lineSnippet } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

interface SqlStatement {
  readonly text: string;
  readonly line: number;
}

interface TableDeclaration {
  readonly displayName: string;
  readonly normalizedName: string;
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

const CREATE_TABLE_RE =
  /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)/i;

const ALTER_RLS_RE =
  /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)\s+(ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY\b/i;

const CREATE_POLICY_RE =
  /^CREATE\s+POLICY\s+((?:"[^"]+"|[A-Za-z_][\w$]*))\s+ON\s+((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)\b([\s\S]*)$/i;

/**
 * Strips SQL comments while preserving newlines and string literals so character
 * offsets map accurately back to 1-indexed line numbers.
 */
function stripSqlCommentsPreservingLines(sql: string): string {
  const chars = Array.from(sql);
  const out: string[] = [];
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  while (i < chars.length) {
    const ch = chars[i] ?? "";
    const next = chars[i + 1] ?? "";

    if (!inDoubleQuote && ch === "'") {
      out.push(ch);
      if (inSingleQuote && next === "'") {
        out.push(next);
        i += 2;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      i += 1;
      continue;
    }

    if (!inSingleQuote && ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      out.push(ch);
      i += 1;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && ch === "-" && next === "-") {
      while (i < chars.length && chars[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < chars.length) {
        if (chars[i] === "*" && chars[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(chars[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function splitSqlStatements(sql: string): SqlStatement[] {
  const cleaned = stripSqlCommentsPreservingLines(sql);
  const statements: SqlStatement[] = [];
  let start = 0;
  let line = 1;
  let stmtLine = 1;
  let seenToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i] ?? "";
    const next = cleaned[i + 1] ?? "";

    if (!seenToken && !/\s/.test(ch)) {
      seenToken = true;
      stmtLine = line;
    }

    if (ch === "\n") line += 1;

    if (!inDouble && ch === "'") {
      if (inSingle && next === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }

    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }

    if (!inSingle && !inDouble && ch === ";") {
      const text = cleaned.slice(start, i).trim();
      if (text.length > 0) {
        statements.push({ text, line: stmtLine });
      }
      start = i + 1;
      seenToken = false;
    }
  }

  const tail = cleaned.slice(start).trim();
  if (tail.length > 0) {
    statements.push({ text: tail, line: stmtLine });
  }
  return statements;
}

function normalizeTableIdent(raw: string): string {
  const parts = raw
    .split(".")
    .map((p) => p.trim().replace(/^"+|"+$/g, "").toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 1) return `public.${parts[0]}`;
  return parts.join(".");
}

function isTrivialTrueCondition(expr: string | undefined): boolean {
  if (!expr) return false;
  const compact = expr.replace(/\s+/g, "").replace(/^\(+|\)+$/g, "").toLowerCase();
  return compact === "true" || compact === "1=1";
}

function extractBalancedClause(tail: string, keywordRe: RegExp): string | undefined {
  const match = keywordRe.exec(tail);
  if (!match) return undefined;
  let idx = match.index + match[0].length;
  while (idx < tail.length && /\s/.test(tail[idx] ?? "")) idx += 1;
  if (tail[idx] !== "(") return undefined;

  let depth = 0;
  const start = idx;
  for (; idx < tail.length; idx++) {
    const ch = tail[idx];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return tail.slice(start, idx + 1);
    }
  }
  return tail.slice(start);
}

function inspectPermissivePolicy(
  file: ScannedFile,
  stmt: SqlStatement,
  out: Finding[],
): void {
  const match = CREATE_POLICY_RE.exec(stmt.text);
  if (!match) return;
  const policyName = (match[1] ?? "").replace(/^"+|"+$/g, "");
  const tableName = (match[2] ?? "").replace(/\s+/g, "");
  const tail = match[3] ?? "";

  const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(tail);
  const command = (forMatch?.[1] ?? "ALL").toUpperCase();
  if (command === "SELECT") return;

  // In PostgreSQL, omitting TO defaults to PUBLIC.
  const toMatch = /\bTO\s+([A-Za-z0-9_,"'\s]+?)(?=\s+(?:USING|WITH\s+CHECK)\b|$)/i.exec(tail);
  const roles = toMatch
    ? (toMatch[1] ?? "")
        .split(",")
        .map((r) => r.trim().replace(/^"+|"+$/g, "").toLowerCase())
    : ["public"];

  const exposesPublicOrAnon = roles.some((role) => role === "anon" || role === "public");
  if (!exposesPublicOrAnon) return;

  const usingExpr = extractBalancedClause(tail, /\bUSING\b/i);
  const checkExpr = extractBalancedClause(tail, /\bWITH\s+CHECK\b/i);

  if (isTrivialTrueCondition(usingExpr) || isTrivialTrueCondition(checkExpr)) {
    out.push(
      createFinding(vdApp002SupabaseRls, {
        file: file.path,
        line: stmt.line,
        snippet: lineSnippet(file, stmt.line),
        why: `RLS policy "${policyName}" on "${tableName}" grants ${command} access to "${roles.join(", ")}" with an unconditional true check.`,
        remediation:
          'Restrict write policies to authenticated users and enforce row ownership checks such as "USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id)".',
      }),
    );
  }
}

export const vdApp002SupabaseRls: Rule = {
  id: "VD-APP-002",
  title: "Missing Supabase Row Level Security (RLS) or overly permissive write policy",
  severity: "critical",
  category: "auth-rls",
  modes: ["app"],
  fileTags: ["sql"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    const createdTables: TableDeclaration[] = [];
    const rlsEnabledTables = new Set<string>();

    const sqlFiles = ctx.files.filter((f) => f.tags.has("sql"));
    for (const file of sqlFiles) {
      const statements = splitSqlStatements(file.content);
      for (const stmt of statements) {
        const createMatch = CREATE_TABLE_RE.exec(stmt.text);
        if (createMatch) {
          const rawIdent = (createMatch[1] ?? "").replace(/\s+/g, "");
          const displayName = rawIdent.replace(/"/g, "");
          createdTables.push({
            displayName,
            normalizedName: normalizeTableIdent(rawIdent),
            file: file.path,
            line: stmt.line,
            snippet: lineSnippet(file, stmt.line),
          });
          continue;
        }

        const alterMatch = ALTER_RLS_RE.exec(stmt.text);
        if (alterMatch) {
          const rawIdent = (alterMatch[1] ?? "").replace(/\s+/g, "");
          const normalized = normalizeTableIdent(rawIdent);
          const action = (alterMatch[2] ?? "").toUpperCase();
          if (action === "ENABLE") {
            rlsEnabledTables.add(normalized);
          } else {
            rlsEnabledTables.delete(normalized);
            findings.push(
              createFinding(vdApp002SupabaseRls, {
                file: file.path,
                line: stmt.line,
                snippet: lineSnippet(file, stmt.line),
                why: `Row Level Security is explicitly disabled on table "${rawIdent.replace(/"/g, "")}".`,
                remediation: `Enable Row Level Security with "ALTER TABLE ${rawIdent} ENABLE ROW LEVEL SECURITY;" and define explicit least-privilege policies.`,
              }),
            );
          }
          continue;
        }

        inspectPermissivePolicy(file, stmt, findings);
      }
    }

    for (const table of createdTables) {
      if (!rlsEnabledTables.has(table.normalizedName)) {
        findings.push(
          createFinding(vdApp002SupabaseRls, {
            file: table.file,
            line: table.line,
            snippet: table.snippet,
            why: `Table "${table.displayName}" is created without an accompanying "ENABLE ROW LEVEL SECURITY" statement.`,
            remediation: `Add "ALTER TABLE ${table.displayName} ENABLE ROW LEVEL SECURITY;" and create restrictive policies for each allowed role and operation.`,
          }),
        );
      }
    }

    return findings;
  },
};
