import type { Finding, Rule, ScannedFile, Severity } from "@vetdock/core";
import { lineSnippet } from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";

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

interface RlsState {
  readonly enabled: boolean;
  readonly displayName: string;
  readonly file: string;
  readonly line: number;
  readonly snippet: string;
}

const CREATE_TABLE_RE =
  /^CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)/i;

const DROP_TABLE_RE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i;

/** Only the API-exposed schema matters: Supabase's Data API serves `public` by default. */
const EXPOSED_SCHEMA = "public";

/** SQL that only makes sense on Supabase (roles, auth helpers, storage schema). */
const SUPABASE_SQL_SIGNAL_RE =
  /\bauth\.(?:uid|jwt|role|users)\b|\b(?:TO|FROM)\s+(?:anon|authenticated|service_role)\b|\bstorage\.(?:objects|buckets)\b|\bsupabase_realtime\b/i;
const SUPABASE_PROJECT_SIGNAL_RE = /@supabase\/|\bSUPABASE_(?:URL|ANON_KEY|SERVICE_ROLE)|\.supabase\.co\b/;

/**
 * Table names whose rows are private by nature. A public `FOR SELECT ... USING (true)`
 * policy is reported only for these; `profiles`, `posts`, `products`, … are
 * commonly world-readable on purpose.
 */
const SENSITIVE_TABLE_RE =
  /(?:^|_)(?:users?|accounts?|customers?|invoices?|payments?|orders?|billing|subscriptions?|transactions?|secrets?|tokens?|api_keys?|credentials?|sessions?|private|admins?|audit_logs?|emails?|addresses|phone_numbers?|medical|health_records?|bank_accounts?|cards?|payouts?|messages?)(?:_|$)/i;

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

    // Dollar-quoted bodies ($$ … $$, $fn$ … $fn$) are copied verbatim.
    if (!inSingleQuote && !inDoubleQuote && ch === "$") {
      const tag = dollarQuoteTagAt(chars.slice(i, i + 66).join(""));
      if (tag !== null) {
        const close = findDollarQuoteClose(chars, i + tag.length, tag);
        const stop = close === -1 ? chars.length : close + tag.length;
        for (; i < stop; i++) out.push(chars[i] ?? "");
        continue;
      }
    }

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

/** Returns `$tag$` / `$$` when `text` starts with a dollar-quote opener. */
function dollarQuoteTagAt(text: string): string | null {
  return /^\$(?:[A-Za-z_][A-Za-z0-9_]{0,63})?\$/.exec(text)?.[0] ?? null;
}

function findDollarQuoteClose(chars: readonly string[], from: number, tag: string): number {
  for (let k = from; k <= chars.length - tag.length; k++) {
    if (chars[k] !== "$") continue;
    let matched = true;
    for (let t = 1; t < tag.length; t++) {
      if (chars[k + t] !== tag[t]) {
        matched = false;
        break;
      }
    }
    if (matched) return k;
  }
  return -1;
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

    if (!inSingle && !inDouble && ch === "$") {
      const tag = dollarQuoteTagAt(cleaned.slice(i, i + 66));
      if (tag !== null) {
        const close = cleaned.indexOf(tag, i + tag.length);
        const stop = close === -1 ? cleaned.length : close + tag.length;
        for (let k = i + 1; k < stop; k++) if (cleaned[k] === "\n") line += 1;
        i = stop - 1;
        continue;
      }
    }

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

function schemaOf(normalized: string): string {
  const dot = normalized.lastIndexOf(".");
  return dot === -1 ? EXPOSED_SCHEMA : normalized.slice(0, dot);
}

function bareTableName(normalized: string): string {
  return normalized.slice(normalized.lastIndexOf(".") + 1);
}

/**
 * RLS is Supabase's access-control boundary only when the database is exposed
 * through the Supabase Data API. Plain Postgres / Prisma migrations without any
 * Supabase signal are out of scope for this rule.
 */
function isSupabaseProject(files: readonly ScannedFile[], sqlFiles: readonly ScannedFile[]): boolean {
  if (sqlFiles.some((f) => /(?:^|\/)supabase\//i.test(f.path) || SUPABASE_SQL_SIGNAL_RE.test(f.content))) {
    return true;
  }
  return files.some(
    (f) =>
      (f.tags.has("js-ts") || f.tags.has("config") || f.tags.has("env")) &&
      SUPABASE_PROJECT_SIGNAL_RE.test(f.content),
  );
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
  const normalizedTable = normalizeTableIdent(tableName);
  if (schemaOf(normalizedTable) !== EXPOSED_SCHEMA) return;
  const tail = match[3] ?? "";

  // AS / FOR / TO clauses all precede USING / WITH CHECK; never parse them out of an expression.
  const exprStart = /\b(?:USING|WITH\s+CHECK)\b/i.exec(tail);
  const header = exprStart ? tail.slice(0, exprStart.index) : tail;

  // A RESTRICTIVE policy can only narrow access, so `USING (true)` there is a no-op, not a grant.
  if (/\bAS\s+RESTRICTIVE\b/i.test(header)) return;

  const forMatch = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(header);
  const command = (forMatch?.[1] ?? "ALL").toUpperCase();

  // In PostgreSQL, omitting TO defaults to PUBLIC.
  const toMatch = /\bTO\s+([\s\S]+)$/i.exec(header);
  const roles = toMatch
    ? (toMatch[1] ?? "")
        .split(",")
        .map((r) => r.trim().replace(/^"+|"+$/g, "").toLowerCase())
        .filter((r) => r.length > 0)
    : ["public"];

  const exposesPublicOrAnon = roles.some((role) => role === "anon" || role === "public");
  const exposesAuthenticated = roles.includes("authenticated");
  if (!exposesPublicOrAnon && !exposesAuthenticated) return;

  const usingTrue = isTrivialTrueCondition(extractBalancedClause(tail, /\bUSING\b/i));
  const checkTrue = isTrivialTrueCondition(extractBalancedClause(tail, /\bWITH\s+CHECK\b/i));
  const roleList = roles.join(", ");

  let severity: Severity | null = null;
  let why = "";
  if (exposesPublicOrAnon) {
    if (command === "SELECT") {
      if (usingTrue && SENSITIVE_TABLE_RE.test(bareTableName(normalizedTable))) {
        severity = "high";
        why = `RLS policy "${policyName}" lets "${roleList}" read every row of sensitive table "${tableName}" (USING (true)).`;
      }
    } else if (command === "INSERT") {
      if (checkTrue) {
        severity = "medium";
        why = `RLS policy "${policyName}" lets unauthenticated "${roleList}" insert arbitrary rows into "${tableName}" (WITH CHECK (true)).`;
      }
    } else if (usingTrue || checkTrue) {
      severity = "critical";
      why = `RLS policy "${policyName}" on "${tableName}" grants ${command} access to "${roleList}" with an unconditional true check.`;
    }
  } else if ((command === "UPDATE" || command === "DELETE" || command === "ALL") && usingTrue) {
    severity = "high";
    why = `RLS policy "${policyName}" lets any signed-in user ${command === "ALL" ? "modify or delete" : command.toLowerCase()} every row of "${tableName}" (USING (true) without an ownership check).`;
  }
  if (severity === null) return;

  out.push(
    createFinding(vdApp002SupabaseRls, {
      file: file.path,
      line: stmt.line,
      severity,
      snippet: lineSnippet(file, stmt.line),
      why,
      remediation:
        'Scope the policy to row ownership, e.g. "USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id)", and grant writes to authenticated users only.',
    }),
  );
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
    // Migrations are applied in lexical (timestamp) order; evaluate them the same way.
    const sqlFiles = ctx.files
      // pgTAP / fixture SQL runs in a rolled-back transaction against a test database.
      .filter((f) => f.tags.has("sql") && !isTestOrFixturePath(f.path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (sqlFiles.length === 0 || !isSupabaseProject(ctx.files, sqlFiles)) return findings;

    const createdTables = new Map<string, TableDeclaration>();
    const rlsStates = new Map<string, RlsState>();

    for (const file of sqlFiles) {
      for (const stmt of splitSqlStatements(file.content)) {
        const createMatch = CREATE_TABLE_RE.exec(stmt.text);
        if (createMatch) {
          const rawIdent = (createMatch[1] ?? "").replace(/\s+/g, "");
          const normalizedName = normalizeTableIdent(rawIdent);
          if (schemaOf(normalizedName) === EXPOSED_SCHEMA && !createdTables.has(normalizedName)) {
            createdTables.set(normalizedName, {
              displayName: rawIdent.replace(/"/g, ""),
              normalizedName,
              file: file.path,
              line: stmt.line,
              snippet: lineSnippet(file, stmt.line),
            });
          }
          continue;
        }

        const dropMatch = DROP_TABLE_RE.exec(stmt.text);
        if (dropMatch) {
          for (const ident of (dropMatch[1] ?? "").split(",")) {
            const normalized = normalizeTableIdent(ident.replace(/\s+/g, ""));
            createdTables.delete(normalized);
            rlsStates.delete(normalized);
          }
          continue;
        }

        const alterMatch = ALTER_RLS_RE.exec(stmt.text);
        if (alterMatch) {
          const rawIdent = (alterMatch[1] ?? "").replace(/\s+/g, "");
          // Last statement wins: a later ENABLE fixes an earlier DISABLE and vice versa.
          rlsStates.set(normalizeTableIdent(rawIdent), {
            enabled: (alterMatch[2] ?? "").toUpperCase() === "ENABLE",
            displayName: rawIdent.replace(/"/g, ""),
            file: file.path,
            line: stmt.line,
            snippet: lineSnippet(file, stmt.line),
          });
          continue;
        }

        inspectPermissivePolicy(file, stmt, findings);
      }
    }

    // One finding per table, at the statement that leaves it unprotected.
    for (const table of createdTables.values()) {
      const state = rlsStates.get(table.normalizedName);
      if (state?.enabled) continue;
      if (state) {
        findings.push(disabledRlsFinding(state));
      } else {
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
    // Tables created outside the scanned migrations but explicitly left with RLS disabled.
    for (const [name, state] of rlsStates) {
      if (!state.enabled && !createdTables.has(name) && schemaOf(name) === EXPOSED_SCHEMA) {
        findings.push(disabledRlsFinding(state));
      }
    }

    return findings;
  },
};

function disabledRlsFinding(state: RlsState): Finding {
  return createFinding(vdApp002SupabaseRls, {
    file: state.file,
    line: state.line,
    snippet: state.snippet,
    why: `Row Level Security is explicitly disabled on table "${state.displayName}".`,
    remediation: `Enable Row Level Security with "ALTER TABLE ${state.displayName} ENABLE ROW LEVEL SECURITY;" and define explicit least-privilege policies.`,
  });
}
