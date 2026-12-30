import type { ScannedFile } from "@vetdock/core";

/**
 * Line-based analysis of FastAPI and Flask route handlers for VD-APP-003.
 *
 * Python has no parser in the scan engine, so handlers are found from their
 * decorators and their bodies are cut by indentation. The checks stay narrow on
 * purpose: a handler is reported only when it answers a mutating HTTP method,
 * performs a recognizable write (ORM / SQL / Supabase / Mongo / Stripe / shell),
 * and shows no authentication signal anywhere in its decorators, signature or body.
 */

export interface PythonRouteFinding {
  readonly line: number;
  readonly method: string;
  readonly route: string;
  /** Auth may be enforced elsewhere (router or app dependencies); report for review. */
  readonly externalAuth: string | null;
}

const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** `@app.post("/items")`, `@router.delete("/x/{id}")`, `@bp.put("/x")` (FastAPI / Flask 2 shortcuts). */
const SHORTCUT_DECORATOR_RE = /^@([A-Za-z_][\w.]*)\.(post|put|patch|delete)\(\s*(?:path\s*=\s*)?[rbuf]?["']([^"']*)["']/i;
/** `@app.route("/x", methods=["POST"])`, `@router.api_route("/x", methods=["PUT"])`. */
const ROUTE_DECORATOR_RE = /^@([A-Za-z_][\w.]*)\.(?:route|api_route)\(\s*[rbuf]?["']([^"']*)["']([\s\S]*)$/i;

const AUTH_SIGNAL_RE = new RegExp(
  [
    String.raw`@\w*(?:login|jwt|token|auth|permission|roles?|admin|session|key)_required\b`,
    String.raw`@(?:requires?_auth|authenticated|protected|auth\.login_required|require_api_key)\b`,
    String.raw`\bDepends\(\s*[\w.]*(?:auth|user|token|current|verify|session|api_?key|admin|principal|jwt|bearer|permission|role)`,
    String.raw`\bSecurity\(`,
    String.raw`\b(?:HTTPBearer|HTTPBasic|OAuth2PasswordBearer|OAuth2AuthorizationCodeBearer|APIKeyHeader|APIKeyCookie|APIKeyQuery)\b`,
    String.raw`\bcurrent_user\b`,
    String.raw`\bget_(?:current_)?(?:user|session|principal|identity)\w*\(`,
    String.raw`\bverify_\w*(?:token|signature|jwt|session|key|webhook|request)\w*\(`,
    String.raw`\bjwt\.decode\(`,
    String.raw`\bget_jwt_identity\(|\bverify_jwt_in_request\(`,
    String.raw`\b(?:auth|supabase\.auth)\.get_user\(`,
    String.raw`request\.headers(?:\.get\(\s*|\[\s*)["'](?:authorization|x-api-key|api-key|x-webhook-secret)["']`,
    String.raw`\babort\(\s*40[13]\b`,
    String.raw`status_code\s*=\s*40[13]\b`,
    String.raw`\bHTTP_40[13]_\w+`,
    String.raw`\bHTTPException\(\s*40[13]\b`,
    String.raw`\bconstruct_event\(`,
    String.raw`\bhmac\.compare_digest\(|\bsecrets\.compare_digest\(`,
    String.raw`\bis_authenticated\b`,
    // Flask session checks, and handlers that verify a password (sign-in, or re-authentication).
    String.raw`["']\w+["']\s+not\s+in\s+(?:flask\.)?session\b|\bnot\s+session\.get\(`,
    String.raw`\bcheck_password\w*\(|\bPasswordHasher\(|\bbcrypt\.checkpw\(`,
  ].join("|"),
  "i",
);

const WRITE_SIGNAL_RES: readonly RegExp[] = [
  /\b(?:db|session|db_session|database|conn|connection|cursor|cur|engine|tx|uow|s)\.(?:add|add_all|commit|delete|merge|bulk_save_objects|bulk_insert_mappings)\(/,
  /\b(?:db|session|db_session|database|conn|connection|cursor|cur|engine|tx)\.(?:execute|executemany)\(/,
  /\.objects\.(?:create|bulk_create|update_or_create|get_or_create)\(/,
  /\.objects\.[\w.()"'=, ]*\.(?:update|delete)\(/,
  /\.(?:save|delete)\(\s*\)/,
  /\.(?:insert_one|insert_many|update_one|update_many|delete_one|delete_many|replace_one|find_one_and_update|find_one_and_delete|find_one_and_replace|bulk_write)\(/,
  /\.(?:table|from_)\([^)]*\)\s*\.(?:insert|update|upsert|delete)\(/,
  /\bsubprocess\.(?:run|call|Popen|check_output|check_call)\(|\bos\.(?:system|popen)\(/,
  /\bstripe\.\w+\.(?:create|modify|delete|cancel)\(/,
  /\bawait\s+[A-Z]\w*\.(?:create|filter\([^)]*\)\.(?:update|delete))\(/,
  /\b[A-Z]\w*\.create\(/,
];

const SQL_WRITE_RE = /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|REPLACE)\b/i;
const SQL_READ_RE = /["']\s*SELECT\b/i;

const PUBLIC_SEGMENTS: ReadonlySet<string> = new Set([
  "auth", "login", "logout", "signin", "sign-in", "signup", "sign-up", "signout", "sign-out", "register",
  "forgot-password", "reset-password", "verify-email", "magic-link", "otp", "oauth", "sso", "token",
  "health", "healthz", "healthcheck", "ping", "ready", "readiness", "liveness",
]);

function isPublicRoute(route: string): boolean {
  const segments = route.split("/").filter((s) => s.length > 0);
  let i = 0;
  if (segments[i]?.toLowerCase() === "api") i += 1;
  if (/^v\d+$/i.test(segments[i] ?? "")) i += 1;
  const first = segments[i]?.toLowerCase();
  return first !== undefined && PUBLIC_SEGMENTS.has(first);
}

/** `POST /users` that takes a password is account registration, which is public by design. */
function isSignupRoute(method: string, route: string, text: string): boolean {
  if (method !== "POST") return false;
  const last = route.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? "";
  return /^(?:users?|accounts?|members?|customers?)$/.test(last) && /\bpassword\b/i.test(text);
}

function indentOf(line: string): number {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0].replace(/\t/g, "    ").length : 0;
}

function stripComment(line: string): string {
  // Good enough for detection: drop `# ...` that is not inside a quoted string on the same line.
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function hasWrite(body: readonly string[]): boolean {
  return body.some((raw) => {
    const line = stripComment(raw);
    return WRITE_SIGNAL_RES.some((re, idx) => {
      if (!re.test(line)) return false;
      // Starting a Stripe checkout / payment is public by design.
      if (/\bstripe\.(?:checkout\.Session|PaymentIntent|SetupIntent)\.create\(/.test(line)) return false;
      // `.execute(...)` counts only for write SQL, or when the statement is not a visible SELECT.
      if (idx === 1) return SQL_WRITE_RE.test(line) || !SQL_READ_RE.test(line);
      return true;
    });
  });
}

/** Router / app variables whose constructor attaches an auth dependency to every route. */
function protectedReceivers(content: string): Set<string> {
  const out = new Set<string>();
  const re = /^([A-Za-z_]\w*)\s*=\s*(?:fastapi\.)?(?:FastAPI|APIRouter)\(([\s\S]{0,600}?)\)\s*$/gm;
  for (let m = re.exec(content); m; m = re.exec(content)) {
    const args = m[2] ?? "";
    if (/dependencies\s*=/.test(args) && AUTH_SIGNAL_RE.test(args)) out.add(m[1] ?? "");
  }
  // Flask: @bp.before_request with an auth check inside protects that blueprint.
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^@([A-Za-z_]\w*)\.before_(?:app_)?request\b/.exec((lines[i] ?? "").trim());
    if (!m) continue;
    const body = functionBody(lines, i);
    if (body && AUTH_SIGNAL_RE.test(body.text)) out.add(m[1] ?? "");
  }
  return out;
}

interface FunctionSlice {
  readonly defLine: number;
  readonly text: string;
  readonly body: readonly string[];
}

/** From a decorator at `start`, finds the `def` it decorates and slices the function body by indentation. */
function functionBody(lines: readonly string[], start: number): FunctionSlice | null {
  let i = start;
  while (i < lines.length && !/^\s*(?:async\s+)?def\s/.test(lines[i] ?? "")) {
    i += 1;
    if (i - start > 40) return null;
  }
  if (i >= lines.length) return null;
  const defLine = i;
  const defIndent = indentOf(lines[i] ?? "");
  // Signature may span several lines: advance to the line ending the header with `:`.
  let header = i;
  while (header < lines.length && !/:\s*(?:#.*)?$/.test(stripComment(lines[header] ?? "").trimEnd() + "")) {
    header += 1;
    if (header - i > 30) break;
  }
  const body: string[] = [];
  for (let j = header + 1; j < lines.length; j += 1) {
    const line = lines[j] ?? "";
    if (line.trim().length === 0) {
      body.push(line);
      continue;
    }
    if (indentOf(line) <= defIndent) break;
    body.push(line);
  }
  return { defLine, text: lines.slice(start, header + 1).join("\n") + "\n" + body.join("\n"), body };
}

/** Reads a decorator that may span several lines, starting at `start`. */
function decoratorText(lines: readonly string[], start: number): string {
  let text = (lines[start] ?? "").trim();
  let depth = 0;
  for (const ch of text) depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
  let i = start + 1;
  while (depth > 0 && i < lines.length && i - start < 20) {
    const next = (lines[i] ?? "").trim();
    text += ` ${next}`;
    for (const ch of next) depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
    i += 1;
  }
  return text;
}

/** True when some file includes routers with an auth dependency (`app.include_router(r, dependencies=[Depends(auth)])`). */
export function hasExternalPythonRouterAuth(files: readonly ScannedFile[]): boolean {
  return files.some(
    (f) =>
      f.tags.has("python") &&
      /include_router\([^)]*dependencies\s*=/.test(f.content) &&
      /include_router\([\s\S]{0,300}?(?:auth|user|token|verify|key)/i.test(f.content),
  );
}

/** Django Ninja: `NinjaAPI(auth=…)` protects every router attached to it. */
export function hasGlobalNinjaAuth(files: readonly ScannedFile[]): boolean {
  return files.some((f) => f.tags.has("python") && /\bNinjaAPI\([^)]{0,400}?\bauth\s*=\s*(?!None\b)/.test(f.content));
}

export function usesNinjaRouter(file: ScannedFile): boolean {
  return /^\s*from\s+ninja(?:\.\w+)*\s+import\b[^\n]*\bRouter\b/m.test(file.content);
}

export function analyzePythonRoutes(file: ScannedFile, externalRouterAuth: boolean): PythonRouteFinding[] {
  if (!/@[\w.]+\.(?:post|put|patch|delete|route|api_route)\(/i.test(file.content)) return [];
  const lines = file.lines;
  const guarded = protectedReceivers(file.content);
  const findings: PythonRouteFinding[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("@")) continue;
    // Only consider the first decorator of a stack; the slice below covers the rest.
    if (i > 0 && (lines[i - 1] ?? "").trim().startsWith("@")) continue;

    const slice = functionBody(lines, i);
    if (!slice) continue;
    const decorators: string[] = [];
    for (let d = i; d < slice.defLine; d += 1) {
      if ((lines[d] ?? "").trim().startsWith("@")) decorators.push(decoratorText(lines, d));
    }

    let method: string | null = null;
    let route = "";
    let receiver = "";
    for (const dec of decorators) {
      const short = SHORTCUT_DECORATOR_RE.exec(dec);
      if (short) {
        receiver = short[1] ?? "";
        method = (short[2] ?? "").toUpperCase();
        route = short[3] ?? "";
        break;
      }
      const generic = ROUTE_DECORATOR_RE.exec(dec);
      if (generic) {
        const methods = /methods\s*=\s*[[(]([^\])]*)[\])]/i.exec(generic[3] ?? "");
        const listed = methods ? [...(methods[1] ?? "").matchAll(/["'](\w+)["']/g)].map((m) => (m[1] ?? "").toUpperCase()) : [];
        const mutation = listed.find((m) => MUTATIONS.has(m));
        if (mutation) {
          receiver = generic[1] ?? "";
          method = mutation;
          route = generic[2] ?? "";
          break;
        }
      }
    }

    if (!method || !MUTATIONS.has(method)) continue;
    if (guarded.has(receiver.split(".")[0] ?? receiver)) continue;
    if (isPublicRoute(route)) continue;
    if (isSignupRoute(method, route, slice.text)) continue;
    if (AUTH_SIGNAL_RE.test(slice.text)) continue;
    if (!hasWrite(slice.body)) continue;

    findings.push({
      line: i + 1,
      method,
      route,
      externalAuth: externalRouterAuth
        ? "Routers are included with auth dependencies elsewhere; confirm one covers this route."
        : null,
    });
    i = slice.defLine;
  }
  return findings;
}
