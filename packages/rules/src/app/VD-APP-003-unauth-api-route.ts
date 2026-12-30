import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeChain,
  getCalleeName,
  getNodeLoc,
  isAstNode,
  lineSnippet,
  staticStringValue,
  templateQuasiTexts,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding, type FindingInput } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";
import { analyzePythonRoutes, hasExternalPythonRouterAuth, hasGlobalNinjaAuth, usesNinjaRouter } from "./python-routes.js";

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const EXPRESS_MUTATION_METHODS = new Set(["post", "put", "patch", "delete"]);

/**
 * First path segment (after `api/` and an optional `vN/`) of endpoints that are
 * public by design: the sign-in / sign-up / recovery flow itself and probes.
 */
const PUBLIC_ENDPOINT_SEGMENTS: ReadonlySet<string> = new Set([
  "auth", "login", "logout", "signin", "sign-in", "signup", "sign-up", "signout", "sign-out", "register",
  "forgot-password", "reset-password", "verify-email", "magic-link", "otp", "oauth", "sso",
  "health", "healthz", "healthcheck", "ping", "ready", "readiness", "liveness",
]);

function firstEndpointSegment(segments: readonly string[]): string | undefined {
  const apiIdx = segments.lastIndexOf("api");
  if (apiIdx === -1) return undefined;
  let idx = apiIdx + 1;
  if (/^v\d+$/i.test(segments[idx] ?? "")) idx += 1;
  return segments[idx]?.toLowerCase().replace(/\.[cm]?[jt]sx?$/i, "");
}

function isPublicEndpointFile(path: string): boolean {
  const first = firstEndpointSegment(path.replace(/\\/g, "/").split("/"));
  return first !== undefined && PUBLIC_ENDPOINT_SEGMENTS.has(first);
}

function isPublicEndpointRoute(route: string): boolean {
  const segments = route.split("/").filter((seg) => seg.length > 0);
  let idx = 0;
  if (segments[idx]?.toLowerCase() === "api") idx += 1;
  if (/^v\d+$/i.test(segments[idx] ?? "")) idx += 1;
  const first = segments[idx]?.toLowerCase();
  return first !== undefined && PUBLIC_ENDPOINT_SEGMENTS.has(first);
}

/** Next.js `middleware.ts` / `proxy.ts` (root or `src/`). */
const NEXT_MIDDLEWARE_FILE_RE = /^(?:src\/)?(?:middleware|proxy)\.[cm]?[jt]s$/i;
const MIDDLEWARE_AUTH_SIGNAL_RE =
  /\b(?:clerkMiddleware|authMiddleware|withAuth|NextAuth|getToken|updateSession|createMiddlewareClient|createServerClient|jwtVerify|kindeMiddleware|auth)\s*\(|supabase\.auth\.|export\s*\{\s*auth\s+as\s+(?:middleware|proxy)\b|export\s+(?:default\s+)?auth\b/;

const APP_ROUTER_FILE_RE = /(?:^|\/)route\.[cm]?[jt]sx?$/i;
const PAGES_API_FILE_RE = /(?:^|\/)pages\/api\/.*\.[cm]?[jt]sx?$/i;

const AUTH_EXACT_NAMES = new Set([
  "auth",
  "getauth",
  "requireauth",
  "withauth",
  "withadmin",
  "authenticate",
  "verifytoken",
  "verifyjwt",
  "jwtverify",
  "getserversession",
  "getsession",
  "getuser",
  "currentuser",
  "verifysession",
  "validatesession",
  "checkauth",
  "assertauth",
  "isauthenticated",
  "authorize",
  "requireadmin",
  "requirerole",
  "ensureauth",
  "ensureauthenticated",
  "protect",
  "authmiddleware",
  "constructevent",
  "verifysignature",
  "verifywebhooksignature",
  "verifywebhook",
  "timingsafeequal",
  "getclaims",
  "validaterequest",
  "jwt",
  "expressjwt",
  "verifysessioncookie",
]);

/** `getCurrentUser`, `requireUser`, `getSessionUser`, `getLoggedInUser`, `requireSession`, `getKindeServerSession`. */
const AUTH_HELPER_RE =
  /^(?:(?:get|require|ensure|assert|check|validate|verify|load|with)(?:current|session|signedin|loggedin|authed|authenticated)?(?:user|session|viewer|principal)|get\w*session|(?:get|require|load)(?:server|current|session)(?:user)?profile)$/;

/** Receivers whose `.verify(...)` is a token / signature check (`jwt.verify`, `jose.jwtVerify`, `wh.verify`). */
const VERIFY_RECEIVER_RE = /(?:jwt|jose|jws|token|webhook|svix|wh|signature|hmac|crypto|verifier)/i;

const WRITE_METHOD_NAMES = new Set([
  "create",
  "createmany",
  "update",
  "updatemany",
  "upsert",
  "delete",
  "deletemany",
  "insert",
  "save",
  "remove",
  "findoneandupdate",
  "findoneanddelete",
  "findbyidandupdate",
  "findbyidanddelete",
  "updateone",
  "deleteone",
  "executeraw",
  "$executeraw",
  "$executerawunsafe",
  "exec",
  "execsync",
]);

const NON_DB_RECEIVERS = new Set([
  "headers",
  "searchparams",
  "cookies",
  "map",
  "set",
  "cache",
  "weakmap",
  "weakset",
  "urlsearchparams",
  "formdata",
  "regexp",
]);

const SQL_WRITE_RE = /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|REPLACE)\b/i;
const SQL_READ_ONLY_RE = /^\s*SELECT\b/i;

function isFunctionLike(node: unknown): node is AstNode {
  return (
    isAstNode(node) &&
    (node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression")
  );
}

function lastSegment(dotted: string): string {
  const cut = dotted.lastIndexOf(".");
  return cut === -1 ? dotted : dotted.slice(cut + 1);
}

function isAuthName(name: string): boolean {
  const lower = lastSegment(name).toLowerCase();
  if (AUTH_EXACT_NAMES.has(lower)) return true;
  if (lower.includes("auth") && !lower.includes("unauth")) return true;
  if (lower.startsWith("constructevent")) return true; // stripe.webhooks.constructEvent / constructEventAsync
  if (AUTH_HELPER_RE.test(lower)) return true;
  if (
    lower.includes("verify") &&
    /(?:sig|token|webhook|session|cookie|jwt|request|hmac)/.test(lower)
  ) {
    return true;
  }
  return false;
}

/** Auth check from a callee chain, including chains through calls: `(await createClient()).auth.getUser()`. */
function isAuthCall(callee: unknown): boolean {
  const chain = getCalleeChain(callee);
  const last = chain.at(-1) ?? "";
  if (last && isAuthName(last)) return true;
  if (last.toLowerCase() === "verify" && chain.slice(0, -1).some((seg) => VERIFY_RECEIVER_RE.test(seg))) {
    return true;
  }
  return false;
}

const SECRET_ENV_NAME_RE = /(?:SECRET|TOKEN|KEY|PASSWORD|PASS)$/i;
const AUTH_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-cron-secret",
  "x-webhook-secret",
  "x-admin-key",
  "x-admin-token",
]);

/** `process.env.CRON_SECRET`, `process.env["ADMIN_TOKEN"]`. */
function referencesSecretEnv(node: unknown): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (child.type === "MemberExpression" || child.type === "OptionalMemberExpression") {
      const name = getCalleeName(child);
      if (name?.startsWith("process.env.") && SECRET_ENV_NAME_RE.test(name.slice("process.env.".length))) {
        found = true;
        return false;
      }
    }
  });
  return found;
}

/**
 * Manual shared-secret checks: `if (req.headers.authorization !== \`Bearer ${process.env.CRON_SECRET}\`)`
 * or `if (request.headers.get("x-api-key") !== process.env.ADMIN_KEY)`.
 */
function isSecretComparison(node: AstNode): boolean {
  if (node.type !== "BinaryExpression") return false;
  const op = node["operator"];
  if (op !== "===" && op !== "!==" && op !== "==" && op !== "!=") return false;
  return referencesSecretEnv(node["left"]) || referencesSecretEnv(node["right"]);
}

function isAuthHeaderRead(node: AstNode): boolean {
  if (node.type === "CallExpression") {
    const chain = getCalleeChain(node["callee"]);
    if (chain.at(-1) === "get" && chain.at(-2) === "headers") {
      const arg0 = Array.isArray(node["arguments"]) ? staticStringValue(node["arguments"][0]) : null;
      return arg0 !== null && AUTH_HEADER_NAMES.has(arg0.toLowerCase());
    }
  }
  if (node.type === "MemberExpression") {
    const chain = getCalleeChain(node);
    return chain.at(-2) === "headers" && AUTH_HEADER_NAMES.has((chain.at(-1) ?? "").toLowerCase());
  }
  return false;
}

function fileUsesSvixVerify(ast: unknown): boolean {
  let hasSvixImport = false;
  let hasVerifyCall = false;

  walkAst(ast, (node) => {
    if (node.type === "ImportDeclaration") {
      const source = staticStringValue(node["source"]);
      if (source && source.toLowerCase().includes("svix")) hasSvixImport = true;
    } else if (node.type === "CallExpression") {
      const callee = getCalleeName(node["callee"]);
      if (callee && (callee === "require" || callee === "Webhook")) {
        const arg0 = Array.isArray(node["arguments"]) ? staticStringValue(node["arguments"][0]) : null;
        if (arg0 && arg0.toLowerCase().includes("svix")) hasSvixImport = true;
      }
      if (callee && lastSegment(callee).toLowerCase() === "verify") {
        hasVerifyCall = true;
      }
    }
  });

  return hasSvixImport && hasVerifyCall;
}

function hasAuthVerification(node: AstNode, svixVerifiedInFile: boolean): boolean {
  if (svixVerifiedInFile) return true;
  let found = false;
  let readsAuthHeader = false;
  let comparesValues = false;

  walkAst(node, (child) => {
    if (found) return false;
    if ((child.type === "CallExpression" || child.type === "OptionalCallExpression") && isAuthCall(child["callee"])) {
      found = true;
      return false;
    }
    if (isSecretComparison(child)) {
      found = true;
      return false;
    }
    if (isAuthHeaderRead(child)) readsAuthHeader = true;
    if (child.type === "BinaryExpression" && /^[!=]==?$/.test(String(child["operator"]))) comparesValues = true;
  });

  // An API key / bearer header read that is then compared counts as a shared-secret check.
  return found || (readsAuthHeader && comparesValues) || hasDenyGuard(node);
}

function extractSqlPreview(arg: unknown): string | null {
  const staticStr = staticStringValue(arg);
  if (staticStr !== null) return staticStr;
  if (isAstNode(arg) && arg.type === "TemplateLiteral") return templateQuasiTexts(arg).join(" ? ");
  return null;
}

/** Receivers whose `update` / `delete` / `set` calls never touch a database. */
const NON_DB_RECEIVER_RE =
  /^(?:headers|searchparams|params|cookies?|cookiestore|map|set|cache|weakmap|weakset|formdata|regexp|hash|hmac|cipher|decipher|signer|verifier|digest|md5|sha\d*|url|logger|console|create(?:hmac|hash|cipheriv|decipheriv|cipher|decipher|sign|verify))$/i;

/** LLM SDK calls named `create` are completions, not data writes. */
const LLM_CREATE_CHAIN_RE =
  /(?:^|\.)(?:chat\.completions|completions|responses|embeddings|moderations|images|audio\.speech|audio\.transcriptions)\.(?:create|generate|stream)$|^anthropic\.(?:beta\.)?messages\.(?:create|stream)$/i;

/** Firebase modular API and MongoDB driver write helpers. */
const EXTRA_WRITE_NAMES: ReadonlySet<string> = new Set([
  "adddoc",
  "setdoc",
  "updatedoc",
  "deletedoc",
  "insertone",
  "insertmany",
  "replaceone",
  "bulkwrite",
  "findoneandreplace",
]);

function isWriteCall(
  node: AstNode,
  execAliases: ReadonlySet<string>,
  memoryCollections: ReadonlySet<string> = EMPTY_SET,
): boolean {
  if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return false;
  const chain = getCalleeChain(node["callee"]);
  if (chain.length === 0) return false;
  const callee = chain.join(".");

  const lowerFull = callee.toLowerCase();
  const seg = (chain.at(-1) ?? "").toLowerCase();
  const receiverSeg = (chain.at(-2) ?? "").toLowerCase();

  if (execAliases.has(callee)) return true;

  if (seg === "query" || seg === "$queryraw" || seg === "$queryrawunsafe") {
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
    const first = args[0];
    // Apollo / GraphQL clients: client.query({ query: GET_ITEMS }).
    if (isAstNode(first) && first.type === "ObjectExpression") {
      const textProp = (Array.isArray(first["properties"]) ? first["properties"] : []).find(
        (prop) => isAstNode(prop) && prop.type === "ObjectProperty" && /^(?:text|sql)$/.test(getCalleeName(prop["key"]) ?? ""),
      );
      const sqlText = isAstNode(textProp) ? extractSqlPreview(textProp["value"]) : null;
      return sqlText !== null && !SQL_READ_ONLY_RE.test(sqlText) && SQL_WRITE_RE.test(sqlText);
    }
    const sqlText = extractSqlPreview(first);
    if (sqlText !== null) {
      if (SQL_READ_ONLY_RE.test(sqlText)) return false;
      if (SQL_WRITE_RE.test(sqlText)) return true;
    }
    return lowerFull.startsWith("db.") || lowerFull.startsWith("pool.") || lowerFull.startsWith("client.");
  }

  if (
    NON_DB_RECEIVERS.has(receiverSeg) ||
    NON_DB_RECEIVER_RE.test(receiverSeg) ||
    lowerFull.endsWith(".headers.set") ||
    (chain.length === 2 && memoryCollections.has(chain[0] ?? ""))
  ) {
    return false;
  }
  if (LLM_CREATE_CHAIN_RE.test(callee)) return false;
  // Starting a checkout or payment is a public action by design: the payment itself is what gets verified.
  if (/stripe\.(?:checkout\.sessions|paymentintents|setupintents)\.create$/.test(lowerFull)) return false;
  if (EXTRA_WRITE_NAMES.has(seg)) return true;

  if (seg === "set" && !lowerFull.includes(".update") && !lowerFull.includes("db.") && !lowerFull.includes("tx.")) {
    return false;
  }

  if (WRITE_METHOD_NAMES.has(seg)) {
    if (seg === "exec" && !lowerFull.includes("child_process") && !lowerFull.includes("cp.")) {
      return false;
    }
    return true;
  }

  if (lowerFull.includes("stripe.") && (seg === "create" || seg === "update" || seg === "del" || seg === "cancel")) {
    return true;
  }

  return false;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/** `const sessions = new Map()`: `.set` / `.delete` on these are in-memory bookkeeping, not data writes. */
function collectMemoryCollections(ast: unknown): Set<string> {
  const names = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type !== "VariableDeclarator" && node.type !== "ClassProperty" && node.type !== "PropertyDefinition") return;
    const target = node.type === "VariableDeclarator" ? node["id"] : node["key"];
    const init = node.type === "VariableDeclarator" ? node["init"] : node["value"];
    if (
      isAstNode(target) &&
      target.type === "Identifier" &&
      isAstNode(init) &&
      init.type === "NewExpression" &&
      /^(?:Map|Set|WeakMap|WeakSet)$/.test(getCalleeName(init["callee"]) ?? "")
    ) {
      names.add(String(target["name"] ?? ""));
    }
  });
  return names;
}

/** Status codes that mean "caller is not authenticated / not allowed". */
const DENY_STATUS_CODES: ReadonlySet<number> = new Set([401, 403]);

/**
 * `if (!(await canEditPost(id))) return new Response(null, { status: 403 })`:
 * a guard that ends the request with 401/403 is an authorization check, even
 * when the helper's name gives nothing away.
 */
function hasDenyGuard(node: AstNode): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (child.type !== "IfStatement") return undefined;
    walkAst(child["consequent"], (inner) => {
      if (found) return false;
      if (inner.type === "NumericLiteral" && DENY_STATUS_CODES.has(Number(inner["value"]))) found = true;
      if (inner.type === "NewExpression" && /(?:Unauthori[sz]ed|Forbidden)/.test(getCalleeName(inner["callee"]) ?? "")) {
        found = true;
      }
      return found ? false : undefined;
    });
    return found ? false : undefined;
  });
  return found;
}

/**
 * Transport / socket lifecycle hooks (`server.onclose = () => …`,
 * `{ onsessioninitialized: (id) => … }`) run on connection events, not on the
 * request: the in-memory session bookkeeping inside them is not a request write.
 */
const LIFECYCLE_HOOK_RE = /^on(?:close|error|end|exit|abort|timeout|finish|drain|open|message|session\w*|connect\w*|disconnect\w*)$/i;

function identifierName(node: unknown): string {
  return isAstNode(node) && node.type === "Identifier" ? String(node["name"] ?? "") : "";
}

function isLifecycleHook(node: AstNode): boolean {
  if (node.type === "AssignmentExpression") {
    const left = node["left"];
    return (
      isFunctionLike(node["right"]) &&
      isAstNode(left) &&
      left.type === "MemberExpression" &&
      LIFECYCLE_HOOK_RE.test(identifierName(left["property"]))
    );
  }
  if (node.type === "ObjectMethod") return LIFECYCLE_HOOK_RE.test(identifierName(node["key"]));
  if (node.type === "ObjectProperty") return isFunctionLike(node["value"]) && LIFECYCLE_HOOK_RE.test(identifierName(node["key"]));
  return false;
}

function hasWriteOperation(
  node: AstNode,
  execAliases: ReadonlySet<string>,
  memoryCollections: ReadonlySet<string> = EMPTY_SET,
): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (isLifecycleHook(child)) return false;
    if (isWriteCall(child, execAliases, memoryCollections)) {
      found = true;
      return false;
    }
  });
  return found;
}

function collectExecAliases(ast: unknown): Set<string> {
  const aliases = new Set<string>();
  let hasChildProcessExec = false;

  walkAst(ast, (node) => {
    if (node.type === "ImportDeclaration") {
      const src = staticStringValue(node["source"]);
      if (src === "child_process" || src === "node:child_process") {
        hasChildProcessExec = true;
        aliases.add("exec");
        aliases.add("execSync");
      }
    } else if (node.type === "VariableDeclarator" && isAstNode(node["id"]) && node["id"].type === "Identifier") {
      const name = String(node["id"]["name"] ?? "");
      const init = node["init"];
      if (hasChildProcessExec && isAstNode(init) && init.type === "CallExpression") {
        const callee = getCalleeName(init["callee"]);
        if (callee === "promisify" || callee === "util.promisify") {
          const arg0 = Array.isArray(init["arguments"]) ? getCalleeName(init["arguments"][0]) : null;
          if (arg0 === "exec" || arg0?.endsWith(".exec")) {
            aliases.add(name);
          }
        }
      }
    }
  });

  return aliases;
}

function argIsAuthMiddleware(arg: unknown): boolean {
  const name = getCalleeName(arg);
  if (name && isAuthName(name)) return true;
  if (isAstNode(arg) && arg.type === "CallExpression") return isAuthCall(arg["callee"]);
  return false;
}

/** Fastify route options: `{ preHandler: [app.authenticate] }`, `{ onRequest: verifyJwt }`. */
function optionsDeclareAuthHook(arg: unknown): boolean {
  if (!isAstNode(arg) || arg.type !== "ObjectExpression" || !Array.isArray(arg["properties"])) return false;
  return arg["properties"].some((prop) => {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") return false;
    const key = getCalleeName(prop["key"]) ?? staticStringValue(prop["key"]);
    if (!key || !/^(?:preHandler|onRequest|preValidation|preParsing)$/.test(key)) return false;
    const value = prop["value"];
    const items = isAstNode(value) && value.type === "ArrayExpression" && Array.isArray(value["elements"])
      ? value["elements"]
      : [value];
    return items.some(argIsAuthMiddleware);
  });
}

function collectFileRouterAuth(ast: unknown): Set<string> {
  const protectedRouters = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
    let usesAuth = false;
    if (callee.endsWith(".use")) {
      usesAuth = args.some(argIsAuthMiddleware);
    } else if (callee.endsWith(".addHook")) {
      // Fastify: app.addHook("onRequest", app.authenticate)
      const hook = staticStringValue(args[0]);
      usesAuth = hook !== null && /^(?:onRequest|preHandler|preValidation)$/.test(hook) && args.slice(1).some(argIsAuthMiddleware);
    }
    if (usesAuth) {
      protectedRouters.add(callee.slice(0, callee.lastIndexOf(".")));
    }
  });
  return protectedRouters;
}

function isApiFile(path: string): boolean {
  return APP_ROUTER_FILE_RE.test(path) || PAGES_API_FILE_RE.test(path);
}

function pagesHandlerSupportsOnlyGet(handler: AstNode): boolean {
  let mentionsMutation = false;
  let checksGet = false;
  walkAst(handler, (node) => {
    if (node.type === "StringLiteral") {
      const val = String(node["value"] ?? "").toUpperCase();
      if (MUTATION_METHODS.has(val)) mentionsMutation = true;
      if (val === "GET") checksGet = true;
    }
  });
  return checksGet && !mentionsMutation;
}

export const vdApp003UnauthApiRoute: Rule = {
  id: "VD-APP-003",
  title: "Unauthenticated API mutation route performing database, admin, or payment writes",
  severity: "high",
  category: "auth-rls",
  modes: ["app"],
  fileTags: ["js-ts", "python"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    // FastAPI / Flask handlers: decorator + indentation analysis (no Python parser needed).
    const pythonExternalAuth = hasExternalPythonRouterAuth(ctx.files);
    const ninjaAuth = hasGlobalNinjaAuth(ctx.files);
    for (const file of ctx.files) {
      if (!file.tags.has("python") || isTestOrFixturePath(file.path)) continue;
      if (ninjaAuth && usesNinjaRouter(file)) continue;
      for (const hit of analyzePythonRoutes(file, pythonExternalAuth)) {
        const input: FindingInput = {
          file: file.path,
          line: hit.line,
          snippet: lineSnippet(file, hit.line),
          why: `${hit.method} route "${hit.route}" writes data without any authentication dependency, decorator, or token check.`,
          remediation:
            "Add an auth dependency (FastAPI: Depends(get_current_user) or Security(...); Flask: @login_required / @jwt_required) or reject the request with 401/403 before writing.",
        };
        findings.push(
          createFinding(
            vdApp003UnauthApiRoute,
            hit.externalAuth ? { ...input, severity: "medium", why: `${input.why} ${hit.externalAuth}` } : input,
          ),
        );
      }
    }
    const nextMiddlewareAuth = ctx.files.some(
      (f) => NEXT_MIDDLEWARE_FILE_RE.test(f.path) && MIDDLEWARE_AUTH_SIGNAL_RE.test(f.content),
    );
    // Express / Fastify apps usually mount auth once (`app.use("/api", requireAuth, router)`)
    // in a different file from the router that defines the handlers.
    const filesWithMountedAuth = new Set<string>();
    for (const file of ctx.files) {
      if (!file.tags.has("js-ts") || isTestOrFixturePath(file.path) || !/\.(?:use|addHook)\s*\(/.test(file.content)) {
        continue;
      }
      const ast = file.getAst();
      if (ast && collectFileRouterAuth(ast).size > 0) filesWithMountedAuth.add(file.path);
    }

    /** Auth enforced outside the handler file cannot be proven statically: report it at medium for review. */
    const push = (input: FindingInput, externalAuth: string | null): void => {
      findings.push(
        createFinding(
          vdApp003UnauthApiRoute,
          externalAuth
            ? { ...input, severity: "medium", why: `${input.why} ${externalAuth}` }
            : input,
        ),
      );
    };

    for (const file of ctx.files) {
      if (!file.tags.has("js-ts") || isTestOrFixturePath(file.path) || isPublicEndpointFile(file.path)) continue;
      const ast = file.getAst();
      if (!ast) continue;

      const execAliases = collectExecAliases(ast);
      const memoryCollections = collectMemoryCollections(ast);
      const svixVerifiedInFile = fileUsesSvixVerify(ast);
      const protectedRouters = collectFileRouterAuth(ast);
      const nextExternalAuth = nextMiddlewareAuth
        ? "Next.js middleware performs authentication; confirm its matcher covers this route."
        : null;
      const expressExternalAuth =
        filesWithMountedAuth.size > 0 && !filesWithMountedAuth.has(file.path)
          ? "Authentication middleware is mounted in another file; confirm it wraps this router."
          : null;

      const functionByName = new Map<string, AstNode>();
      walkAst(ast, (node) => {
        if (node.type === "FunctionDeclaration" && isAstNode(node["id"]) && typeof node["id"]["name"] === "string") {
          functionByName.set(node["id"]["name"], node);
        } else if (
          node.type === "VariableDeclarator" &&
          isAstNode(node["id"]) &&
          typeof node["id"]["name"] === "string" &&
          isFunctionLike(node["init"])
        ) {
          functionByName.set(node["id"]["name"], node["init"]);
        }
      });

      const appRouterHandlers: Array<{ method: string; fn: AstNode; reportNode: AstNode }> = [];

      walkAst(ast, (node) => {
        // 1. Next.js App Router: export async function POST / export const POST = ...
        if (isApiFile(file.path) && APP_ROUTER_FILE_RE.test(file.path) && node.type === "ExportNamedDeclaration") {
          const decl = node["declaration"];
          if (isAstNode(decl) && decl.type === "FunctionDeclaration" && isAstNode(decl["id"])) {
            const method = String(decl["id"]["name"] ?? "");
            if (MUTATION_METHODS.has(method)) {
              appRouterHandlers.push({ method, fn: decl, reportNode: decl });
            }
          } else if (isAstNode(decl) && decl.type === "VariableDeclaration" && Array.isArray(decl["declarations"])) {
            for (const item of decl["declarations"]) {
              if (!isAstNode(item) || !isAstNode(item["id"])) continue;
              const method = String(item["id"]["name"] ?? "");
              if (!MUTATION_METHODS.has(method)) continue;
              const init = item["init"];
              if (isFunctionLike(init)) {
                appRouterHandlers.push({ method, fn: init, reportNode: item });
              } else if (isAstNode(init) && init.type === "CallExpression") {
                if (isAuthCall(init["callee"])) continue;
                const innerFn = Array.isArray(init["arguments"]) ? init["arguments"].find(isFunctionLike) : undefined;
                if (innerFn) appRouterHandlers.push({ method, fn: innerFn, reportNode: item });
              } else if (isAstNode(init) && init.type === "Identifier" && typeof init["name"] === "string") {
                // export const POST = handler;
                const targetFn = functionByName.get(init["name"]);
                if (targetFn) appRouterHandlers.push({ method, fn: targetFn, reportNode: item });
              }
            }
          } else if (!decl && Array.isArray(node["specifiers"])) {
            for (const spec of node["specifiers"]) {
              if (!isAstNode(spec) || !isAstNode(spec["exported"]) || !isAstNode(spec["local"])) continue;
              const exported = String(spec["exported"]["name"] ?? "");
              const local = String(spec["local"]["name"] ?? "");
              if (MUTATION_METHODS.has(exported)) {
                const targetFn = functionByName.get(local);
                if (targetFn) appRouterHandlers.push({ method: exported, fn: targetFn, reportNode: targetFn });
              }
            }
          }
          return;
        }

        // 2. Next.js Pages API: export default handler
        if (PAGES_API_FILE_RE.test(file.path) && node.type === "ExportDefaultDeclaration") {
          const decl = node["declaration"];
          let fn: AstNode | undefined;
          if (isFunctionLike(decl)) fn = decl;
          else if (isAstNode(decl) && decl.type === "Identifier" && typeof decl["name"] === "string") {
            fn = functionByName.get(decl["name"]);
          }
          if (
            fn &&
            !pagesHandlerSupportsOnlyGet(fn) &&
            hasWriteOperation(fn, execAliases, memoryCollections) &&
            !hasAuthVerification(fn, svixVerifiedInFile)
          ) {
            const loc = getNodeLoc(fn);
            push(
              {
                file: file.path,
                line: loc.line,
                ...(loc.column !== undefined ? { column: loc.column } : {}),
                snippet: lineSnippet(file, loc.line),
                why: "Pages API handler performs write operations without verifying caller authentication or webhook signatures.",
                remediation:
                  "Verify the caller session/token (e.g., getServerSession, getUser, verifyToken) or webhook signature before executing database or admin writes.",
              },
              nextExternalAuth,
            );
          }
          return;
        }

        // 3. Express / Fastify / Hono: app.post("/route", ...handlers)
        if (node.type === "CallExpression") {
          const callee = getCalleeName(node["callee"]);
          if (!callee || !callee.includes(".")) return;
          const method = lastSegment(callee).toLowerCase();
          if (!EXPRESS_MUTATION_METHODS.has(method)) return;

          const receiver = callee.slice(0, callee.lastIndexOf("."));
          if (protectedRouters.has(receiver)) return;

          const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
          if (args.length < 2) return;
          const routePath = staticStringValue(args[0]);
          if (!routePath || !routePath.startsWith("/")) return;
          if (isPublicEndpointRoute(routePath)) return;

          const trailing = args.slice(1);
          if (trailing.some((arg) => argIsAuthMiddleware(arg) || optionsDeclareAuthHook(arg))) return;

          for (const arg of trailing) {
            const handlerFn = isFunctionLike(arg)
              ? arg
              : isAstNode(arg) && arg.type === "Identifier" && typeof arg["name"] === "string"
                ? functionByName.get(arg["name"])
                : undefined;
            if (!handlerFn) continue;
            if (hasWriteOperation(handlerFn, execAliases, memoryCollections) && !hasAuthVerification(handlerFn, svixVerifiedInFile)) {
              const loc = getNodeLoc(node);
              push(
                {
                  file: file.path,
                  line: loc.line,
                  ...(loc.column !== undefined ? { column: loc.column } : {}),
                  snippet: lineSnippet(file, loc.line),
                  why: `${method.toUpperCase()} route "${routePath}" executes write operations without authentication middleware or session verification.`,
                  remediation:
                    "Attach authentication middleware (such as requireAuth/verifyToken) or validate the user session/webhook signature at the start of the handler.",
                },
                expressExternalAuth,
              );
              break;
            }
          }
        }
      });

      for (const entry of appRouterHandlers) {
        if (hasWriteOperation(entry.fn, execAliases, memoryCollections) && !hasAuthVerification(entry.fn, svixVerifiedInFile)) {
          const loc = getNodeLoc(entry.reportNode);
          push(
            {
              file: file.path,
              line: loc.line,
              ...(loc.column !== undefined ? { column: loc.column } : {}),
              snippet: lineSnippet(file, loc.line),
              why: `API ${entry.method} handler performs write operations without verifying caller authentication or webhook signatures.`,
              remediation:
                "Call an auth helper (such as auth(), getServerSession(), getUser(), or verifyToken()) and return 401/403 before performing mutations.",
            },
            nextExternalAuth,
          );
        }
      }
    }

    return findings;
  },
};
