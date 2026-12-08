import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeName,
  getNodeLoc,
  getPropertyKeyName,
  isAstNode,
  lineSnippet,
  staticStringValue,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

const ALLOW_ORIGIN_HEADER = "access-control-allow-origin";
const ALLOW_CREDS_HEADER = "access-control-allow-credentials";

const ALLOWLIST_CALL_RE = /(?:includes|has|indexOf|test|match|some)$/i;

function isTrueValue(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "BooleanLiteral") return node["value"] === true;
  const str = staticStringValue(node);
  return str !== null && str.trim().toLowerCase() === "true";
}

function isWildcardOrigin(node: unknown): boolean {
  const str = staticStringValue(node);
  if (str !== null) return str.trim() === "*";
  if (isAstNode(node) && node.type === "ArrayExpression" && Array.isArray(node["elements"])) {
    return node["elements"].some((el) => staticStringValue(el)?.trim() === "*");
  }
  return false;
}

function isOriginHeaderAccess(node: unknown, originVars: ReadonlySet<string>): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "Identifier" && typeof node["name"] === "string") {
    return originVars.has(node["name"]);
  }
  const dotted = getCalleeName(node);
  if (dotted && /(?:^|\.)headers\.origin$/i.test(dotted)) return true;

  if (node.type === "CallExpression") {
    const callee = getCalleeName(node["callee"]);
    const arg0 = Array.isArray(node["arguments"]) ? staticStringValue(node["arguments"][0]) : null;
    if (
      callee &&
      (/(?:^|\.)headers\.get$/i.test(callee) || /(?:^|\.)header$/i.test(callee) || callee.endsWith(".get")) &&
      arg0?.toLowerCase() === "origin"
    ) {
      return true;
    }
  }

  if (node.type === "LogicalExpression" && (node["operator"] === "??" || node["operator"] === "||")) {
    return isOriginHeaderAccess(node["left"], originVars);
  }

  return false;
}

function collectOriginVariables(scopeNode: object): Set<string> {
  const vars = new Set<string>();
  walkAst(scopeNode, (node) => {
    if (node.type === "VariableDeclarator" && isAstNode(node["id"]) && typeof node["id"]["name"] === "string") {
      if (isOriginHeaderAccess(node["init"], vars)) {
        vars.add(node["id"]["name"]);
      }
    }
  });
  return vars;
}

function scopeHasOriginAllowlistCheck(scopeNode: object, originVars: ReadonlySet<string>): boolean {
  let hasGuard = false;

  walkAst(scopeNode, (node) => {
    if (hasGuard) return false;

    if (node.type === "CallExpression") {
      const callee = getCalleeName(node["callee"]);
      if (callee && ALLOWLIST_CALL_RE.test(callee)) {
        const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
        if (
          args.some((arg) => isOriginHeaderAccess(arg, originVars)) ||
          /allow|whitelist|origins/i.test(callee)
        ) {
          hasGuard = true;
          return false;
        }
      }
    }

    if (node.type === "BinaryExpression" && (node["operator"] === "===" || node["operator"] === "!==" || node["operator"] === "==")) {
      if (isOriginHeaderAccess(node["left"], originVars) || isOriginHeaderAccess(node["right"], originVars)) {
        hasGuard = true;
        return false;
      }
    }
  });

  return hasGuard;
}

function isFunctionBoundary(node: AstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ObjectMethod" ||
    node.type === "ClassMethod" ||
    node.type === "Program"
  );
}

function enclosingScope(ancestors: readonly AstNode[], fallback: object): object {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const candidate = ancestors[i];
    if (candidate && isFunctionBoundary(candidate)) return candidate;
  }
  return fallback;
}

function inspectKeyValHeaderArray(arr: AstNode, file: ScannedFile, out: Finding[]): void {
  const elements = Array.isArray(arr["elements"]) ? arr["elements"] : [];
  let originWildcardNode: AstNode | null = null;
  let credsTrueNode: AstNode | null = null;

  for (const el of elements) {
    if (!isAstNode(el) || el.type !== "ObjectExpression" || !Array.isArray(el["properties"])) continue;
    let keyVal: string | null = null;
    let valueNode: unknown = null;

    for (const prop of el["properties"]) {
      if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
      const propName = getPropertyKeyName(prop);
      if (propName === "key") keyVal = staticStringValue(prop["value"])?.toLowerCase() ?? null;
      if (propName === "value") valueNode = prop["value"];
    }

    if (keyVal === ALLOW_ORIGIN_HEADER && isWildcardOrigin(valueNode)) {
      originWildcardNode = el;
    } else if (keyVal === ALLOW_CREDS_HEADER && isTrueValue(valueNode)) {
      credsTrueNode = el;
    }
  }

  if (originWildcardNode && credsTrueNode) {
    const loc = getNodeLoc(originWildcardNode);
    out.push(
      createFinding(vdApp004WildcardCors, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why: 'Wildcard "Access-Control-Allow-Origin: *" is paired with "Access-Control-Allow-Credentials: true".',
        remediation:
          "Replace the wildcard origin with an explicit allowlist of trusted origins when credentials are enabled.",
      }),
    );
  }
}

function inspectHeaderObject(obj: AstNode, file: ScannedFile, originVars: ReadonlySet<string>, hasAllowlist: boolean, out: Finding[]): void {
  const props = Array.isArray(obj["properties"]) ? obj["properties"] : [];
  let wildcardOriginNode: AstNode | null = null;
  let credsTrueNode: AstNode | null = null;

  for (const prop of props) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    const key = getPropertyKeyName(prop)?.toLowerCase();
    if (!key) continue;

    if (key === ALLOW_ORIGIN_HEADER) {
      if (isWildcardOrigin(prop["value"])) {
        wildcardOriginNode = prop;
      } else if (isOriginHeaderAccess(prop["value"], originVars) && !hasAllowlist) {
        const loc = getNodeLoc(prop);
        out.push(
          createFinding(vdApp004WildcardCors, {
            file: file.path,
            line: loc.line,
            ...(loc.column !== undefined ? { column: loc.column } : {}),
            snippet: lineSnippet(file, loc.line),
            why: "Request Origin header is reflected directly into Access-Control-Allow-Origin without an allowlist check.",
            remediation:
              "Validate the incoming Origin header against a strict allowlist of trusted origins before echoing it back.",
          }),
        );
      }
    } else if (key === ALLOW_CREDS_HEADER && isTrueValue(prop["value"])) {
      credsTrueNode = prop;
    }
  }

  if (wildcardOriginNode && credsTrueNode) {
    const loc = getNodeLoc(wildcardOriginNode);
    out.push(
      createFinding(vdApp004WildcardCors, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why: 'Wildcard "Access-Control-Allow-Origin: *" is combined with "Access-Control-Allow-Credentials: true".',
        remediation:
          "Use an explicit origin allowlist instead of '*' whenever Access-Control-Allow-Credentials is enabled.",
      }),
    );
  }
}

function inspectCorsCall(call: AstNode, file: ScannedFile, originVars: ReadonlySet<string>, hasAllowlist: boolean, out: Finding[]): void {
  const callee = getCalleeName(call["callee"]);
  if (!callee) return;
  const lower = callee.toLowerCase();
  const args = Array.isArray(call["arguments"]) ? call["arguments"] : [];

  let optionsObj: AstNode | null = null;
  if (lower === "cors" || lower.endsWith(".cors")) {
    if (isAstNode(args[0]) && args[0].type === "ObjectExpression") optionsObj = args[0];
  } else if (lower.endsWith(".register") && getCalleeName(args[0])?.toLowerCase().includes("cors")) {
    if (isAstNode(args[1]) && args[1].type === "ObjectExpression") optionsObj = args[1];
  }
  if (!optionsObj || !Array.isArray(optionsObj["properties"])) return;

  let originProp: AstNode | null = null;
  let credsTrue = false;
  let reflectsOrigin = false;

  for (const prop of optionsObj["properties"]) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    const key = getPropertyKeyName(prop);
    if (key === "credentials" && isTrueValue(prop["value"])) {
      credsTrue = true;
    } else if (key === "origin") {
      if (isTrueValue(prop["value"]) || isWildcardOrigin(prop["value"])) {
        originProp = prop;
      } else if (isOriginHeaderAccess(prop["value"], originVars) && !hasAllowlist) {
        reflectsOrigin = true;
        originProp = prop;
      }
    }
  }

  if (reflectsOrigin && originProp) {
    const loc = getNodeLoc(originProp);
    out.push(
      createFinding(vdApp004WildcardCors, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why: "CORS origin reflects the request Origin header without an allowlist check.",
        remediation: "Pass an explicit array of allowed origins or validate the origin against a trusted allowlist.",
      }),
    );
  } else if (credsTrue && originProp) {
    const loc = getNodeLoc(call);
    out.push(
      createFinding(vdApp004WildcardCors, {
        file: file.path,
        line: loc.line,
        ...(loc.column !== undefined ? { column: loc.column } : {}),
        snippet: lineSnippet(file, loc.line),
        why: "CORS middleware enables credentials alongside permissive origin reflection or wildcard ('origin: true' / '*').",
        remediation:
          "Configure an explicit allowlist of trusted origins in cors({ origin: ['https://app.example.com'], credentials: true }).",
      }),
    );
  }
}

function scanJsonConfigForCors(file: ScannedFile, out: Finding[]): void {
  if (!file.path.toLowerCase().endsWith(".json")) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return;
  }

  const walkJson = (value: unknown): void => {
    if (Array.isArray(value)) {
      let hasWildcard = false;
      let hasCreds = false;
      for (const item of value) {
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const key = typeof rec["key"] === "string" ? rec["key"].toLowerCase() : "";
          const val = String(rec["value"] ?? "").trim().toLowerCase();
          if (key === ALLOW_ORIGIN_HEADER && val === "*") hasWildcard = true;
          if (key === ALLOW_CREDS_HEADER && val === "true") hasCreds = true;
        }
        walkJson(item);
      }
      if (hasWildcard && hasCreds) {
        const lineIdx = file.lines.findIndex((l) => /Access-Control-Allow-Origin/i.test(l));
        const line = lineIdx >= 0 ? lineIdx + 1 : 1;
        out.push(
          createFinding(vdApp004WildcardCors, {
            file: file.path,
            line,
            snippet: lineSnippet(file, line),
            why: 'JSON header config pairs "Access-Control-Allow-Origin: *" with "Access-Control-Allow-Credentials: true".',
            remediation: "Replace '*' with an explicit trusted origin when Access-Control-Allow-Credentials is true.",
          }),
        );
      }
      return;
    }

    if (typeof value === "object" && value !== null) {
      const entries = Object.entries(value as Record<string, unknown>);
      let hasWildcard = false;
      let hasCreds = false;
      for (const [k, v] of entries) {
        const lowerK = k.toLowerCase();
        const lowerV = String(v ?? "").trim().toLowerCase();
        if (lowerK === ALLOW_ORIGIN_HEADER && lowerV === "*") hasWildcard = true;
        if (lowerK === ALLOW_CREDS_HEADER && lowerV === "true") hasCreds = true;
        walkJson(v);
      }
      if (hasWildcard && hasCreds) {
        const lineIdx = file.lines.findIndex((l) => /Access-Control-Allow-Origin/i.test(l));
        const line = lineIdx >= 0 ? lineIdx + 1 : 1;
        out.push(
          createFinding(vdApp004WildcardCors, {
            file: file.path,
            line,
            snippet: lineSnippet(file, line),
            why: 'JSON configuration pairs "Access-Control-Allow-Origin: *" with "Access-Control-Allow-Credentials: true".',
            remediation: "Replace '*' with an explicit trusted origin when Access-Control-Allow-Credentials is true.",
          }),
        );
      }
    }
  };

  walkJson(parsed);
}

export const vdApp004WildcardCors: Rule = {
  id: "VD-APP-004",
  title: "Overly permissive CORS configuration with credentials or unchecked origin reflection",
  severity: "high",
  category: "web-security",
  modes: ["app"],
  fileTags: ["js-ts", "config"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];

    for (const file of ctx.files) {
      if (!file.tags.has("js-ts")) {
        scanJsonConfigForCors(file, findings);
        continue;
      }

      const ast = file.getAst();
      if (!ast) continue;

      const scopeInfo = new WeakMap<object, { originVars: Set<string>; hasAllowlist: boolean }>();
      const infoFor = (scope: object) => {
        let cached = scopeInfo.get(scope);
        if (!cached) {
          const originVars = collectOriginVariables(scope);
          const hasAllowlist = scopeHasOriginAllowlistCheck(scope, originVars);
          cached = { originVars, hasAllowlist };
          scopeInfo.set(scope, cached);
        }
        return cached;
      };

      const scopeHeaderSets = new WeakMap<
        object,
        { wildcardLine: number | null; credsTrue: boolean }
      >();

      walkAst(ast, (node, ancestors) => {
        const scope = enclosingScope(ancestors, ast);
        const { originVars, hasAllowlist } = infoFor(scope);

        if (node.type === "ArrayExpression") {
          inspectKeyValHeaderArray(node, file, findings);
        } else if (node.type === "ObjectExpression") {
          inspectHeaderObject(node, file, originVars, hasAllowlist, findings);
        } else if (node.type === "CallExpression") {
          inspectCorsCall(node, file, originVars, hasAllowlist, findings);

          const callee = getCalleeName(node["callee"]);
          const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
          if (
            callee &&
            (/(?:^|\.)setHeader$/i.test(callee) ||
              /(?:^|\.)header$/i.test(callee) ||
              /(?:^|\.)headers\.set$/i.test(callee) ||
              /(?:^|\.)headers\.append$/i.test(callee)) &&
            args.length >= 2
          ) {
            const headerName = staticStringValue(args[0])?.toLowerCase();
            if (headerName === ALLOW_ORIGIN_HEADER) {
              if (isWildcardOrigin(args[1])) {
                const state = scopeHeaderSets.get(scope) ?? { wildcardLine: null, credsTrue: false };
                state.wildcardLine = getNodeLoc(node).line;
                scopeHeaderSets.set(scope, state);
              } else if (isOriginHeaderAccess(args[1], originVars) && !hasAllowlist) {
                const loc = getNodeLoc(node);
                findings.push(
                  createFinding(vdApp004WildcardCors, {
                    file: file.path,
                    line: loc.line,
                    ...(loc.column !== undefined ? { column: loc.column } : {}),
                    snippet: lineSnippet(file, loc.line),
                    why: "Request Origin header is reflected directly into Access-Control-Allow-Origin without an allowlist check.",
                    remediation:
                      "Verify the request Origin against a strict allowlist before setting Access-Control-Allow-Origin.",
                  }),
                );
              }
            } else if (headerName === ALLOW_CREDS_HEADER && isTrueValue(args[1])) {
              const state = scopeHeaderSets.get(scope) ?? { wildcardLine: null, credsTrue: false };
              state.credsTrue = true;
              scopeHeaderSets.set(scope, state);
            }
          }
        }
      });

      // Emit paired setHeader/headers.set wildcard + credentials findings per enclosing scope.
      walkAst(ast, (node) => {
        if (!isFunctionBoundary(node)) return;
        const state = scopeHeaderSets.get(node);
        if (state && state.wildcardLine !== null && state.credsTrue) {
          const line = state.wildcardLine;
          findings.push(
            createFinding(vdApp004WildcardCors, {
              file: file.path,
              line,
              snippet: lineSnippet(file, line),
              why: 'Response sets "Access-Control-Allow-Origin: *" together with "Access-Control-Allow-Credentials: true".',
              remediation:
                "Replace '*' with an allowlisted origin when Access-Control-Allow-Credentials is set to true.",
            }),
          );
          scopeHeaderSets.delete(node);
        }
      });
    }

    return findings;
  },
};
