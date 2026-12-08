import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeName,
  getNodeLoc,
  isAstNode,
  lineSnippet,
  staticStringValue,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const EXPRESS_MUTATION_METHODS = new Set(["post", "put", "patch", "delete"]);

const SKIPPED_FILE_PATH_RE =
  /(?:^|\/)(?:app\/)?api\/auth(?:\/|$)|(?:^|\/)(?:app\/|pages\/)?api\/(?:login|signup|health)(?:\/route)?\.[cm]?[jt]sx?$/i;
const SKIPPED_ROUTE_LITERAL_RE =
  /^\/(?:api\/)?(?:auth(?:\/|$)|login(?:\/|$)|signup(?:\/|$)|health(?:\/|$))/i;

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
]);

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
  if (lower.includes("verify") && (lower.includes("sig") || lower.includes("token") || lower.includes("webhook"))) {
    return true;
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

  walkAst(node, (child) => {
    if (found) return false;
    if (child.type === "CallExpression") {
      const callee = getCalleeName(child["callee"]);
      if (callee && isAuthName(callee)) {
        found = true;
        return false;
      }
      if (callee && lastSegment(callee).toLowerCase() === "constructevent") {
        found = true;
        return false;
      }
    }
  });

  return found;
}

function extractSqlPreview(arg: unknown): string | null {
  const staticStr = staticStringValue(arg);
  if (staticStr !== null) return staticStr;
  if (isAstNode(arg) && arg.type === "TemplateLiteral" && Array.isArray(arg["quasis"])) {
    return arg["quasis"]
      .map((q) => (isAstNode(q) && isAstNode(q["value"]) ? String(q["value"]["raw"] ?? "") : ""))
      .join(" ");
  }
  return null;
}

function isWriteCall(node: AstNode, execAliases: ReadonlySet<string>): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = getCalleeName(node["callee"]);
  if (!callee) return false;

  const lowerFull = callee.toLowerCase();
  const seg = lastSegment(callee).toLowerCase();
  const receiverSeg = callee.includes(".") ? lastSegment(callee.slice(0, callee.lastIndexOf("."))).toLowerCase() : "";

  if (execAliases.has(callee)) return true;

  if (seg === "query" || seg === "$queryraw" || seg === "$queryrawunsafe") {
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
    const sqlText = extractSqlPreview(args[0]);
    if (sqlText !== null) {
      if (SQL_WRITE_RE.test(sqlText)) return true;
      if (SQL_READ_ONLY_RE.test(sqlText)) return false;
    }
    return lowerFull.startsWith("db.") || lowerFull.startsWith("pool.") || lowerFull.startsWith("client.");
  }

  if (NON_DB_RECEIVERS.has(receiverSeg) || lowerFull.endsWith(".headers.set")) {
    return false;
  }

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

function hasWriteOperation(node: AstNode, execAliases: ReadonlySet<string>): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (isWriteCall(child, execAliases)) {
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

function collectFileRouterAuth(ast: unknown): Set<string> {
  const protectedRouters = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = getCalleeName(node["callee"]);
    if (!callee || !callee.endsWith(".use")) return;
    const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
    const usesAuth = args.some((arg) => {
      const name = getCalleeName(arg);
      if (name && isAuthName(name)) return true;
      if (isAstNode(arg) && arg.type === "CallExpression") {
        const inner = getCalleeName(arg["callee"]);
        return inner ? isAuthName(inner) : false;
      }
      return false;
    });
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
  fileTags: ["js-ts"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      if (!file.tags.has("js-ts") || SKIPPED_FILE_PATH_RE.test(file.path)) continue;
      const ast = file.getAst();
      if (!ast) continue;

      const execAliases = collectExecAliases(ast);
      const svixVerifiedInFile = fileUsesSvixVerify(ast);
      const protectedRouters = collectFileRouterAuth(ast);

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
                const wrapperName = getCalleeName(init["callee"]);
                if (wrapperName && isAuthName(wrapperName)) continue;
                const innerFn = Array.isArray(init["arguments"]) ? init["arguments"].find(isFunctionLike) : undefined;
                if (innerFn) appRouterHandlers.push({ method, fn: innerFn, reportNode: item });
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
            hasWriteOperation(fn, execAliases) &&
            !hasAuthVerification(fn, svixVerifiedInFile)
          ) {
            const loc = getNodeLoc(fn);
            findings.push(
              createFinding(vdApp003UnauthApiRoute, {
                file: file.path,
                line: loc.line,
                ...(loc.column !== undefined ? { column: loc.column } : {}),
                snippet: lineSnippet(file, loc.line),
                why: "Pages API handler performs write operations without verifying caller authentication or webhook signatures.",
                remediation:
                  "Verify the caller session/token (e.g., getServerSession, getUser, verifyToken) or webhook signature before executing database or admin writes.",
              }),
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
          if (SKIPPED_ROUTE_LITERAL_RE.test(routePath)) return;

          const trailing = args.slice(1);
          const hasAuthMiddleware = trailing.some((arg) => {
            const name = getCalleeName(arg);
            if (name && isAuthName(name)) return true;
            if (isAstNode(arg) && arg.type === "CallExpression") {
              const inner = getCalleeName(arg["callee"]);
              return inner ? isAuthName(inner) : false;
            }
            return false;
          });
          if (hasAuthMiddleware) return;

          for (const arg of trailing) {
            const handlerFn = isFunctionLike(arg)
              ? arg
              : isAstNode(arg) && arg.type === "Identifier" && typeof arg["name"] === "string"
                ? functionByName.get(arg["name"])
                : undefined;
            if (!handlerFn) continue;
            if (hasWriteOperation(handlerFn, execAliases) && !hasAuthVerification(handlerFn, svixVerifiedInFile)) {
              const loc = getNodeLoc(node);
              findings.push(
                createFinding(vdApp003UnauthApiRoute, {
                  file: file.path,
                  line: loc.line,
                  ...(loc.column !== undefined ? { column: loc.column } : {}),
                  snippet: lineSnippet(file, loc.line),
                  why: `${method.toUpperCase()} route "${routePath}" executes write operations without authentication middleware or session verification.`,
                  remediation:
                    "Attach authentication middleware (such as requireAuth/verifyToken) or validate the user session/webhook signature at the start of the handler.",
                }),
              );
              break;
            }
          }
        }
      });

      for (const entry of appRouterHandlers) {
        if (hasWriteOperation(entry.fn, execAliases) && !hasAuthVerification(entry.fn, svixVerifiedInFile)) {
          const loc = getNodeLoc(entry.reportNode);
          findings.push(
            createFinding(vdApp003UnauthApiRoute, {
              file: file.path,
              line: loc.line,
              ...(loc.column !== undefined ? { column: loc.column } : {}),
              snippet: lineSnippet(file, loc.line),
              why: `API ${entry.method} handler performs write operations without verifying caller authentication or webhook signatures.`,
              remediation:
                "Call an auth helper (such as auth(), getServerSession(), getUser(), or verifyToken()) and return 401/403 before performing mutations.",
            }),
          );
        }
      }
    }

    return findings;
  },
};
