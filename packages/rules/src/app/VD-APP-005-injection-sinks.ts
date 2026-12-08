import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeName,
  getNodeLoc,
  getPropertyKeyName,
  isAstNode,
  isDynamicStringConcat,
  isInterpolatedTemplate,
  lineSnippet,
  staticStringValue,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";

const SQL_UNSAFE_CALLEE_RE = /(?:^|\.)(?:\$queryRawUnsafe|\$executeRawUnsafe|query)$/;

const SANITIZER_NAMES = new Set([
  "sanitize",
  "sanitizehtml",
  "xss",
  "purify",
  "cleanhtml",
  "escapehtml",
]);

function lastSegment(name: string): string {
  const cut = name.lastIndexOf(".");
  return cut === -1 ? name : name.slice(cut + 1);
}

function isSanitizerCall(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return isSanitizerCall(node["expression"]);
  }
  if (node.type !== "CallExpression") return false;
  const callee = getCalleeName(node["callee"]);
  if (!callee) return false;
  const lower = callee.toLowerCase();
  const seg = lastSegment(lower);
  return SANITIZER_NAMES.has(seg) || lower.includes("dompurify.sanitize") || lower.includes("sanitizehtml");
}

function collectFileContext(ast: unknown): {
  childProcessNamespaces: Set<string>;
  execFunctions: Set<string>;
  sanitizedVars: Set<string>;
  dynamicSqlVars: Set<string>;
} {
  const childProcessNamespaces = new Set<string>(["child_process", "childProcess"]);
  const execFunctions = new Set<string>(["execSync"]);
  const sanitizedVars = new Set<string>();
  const dynamicSqlVars = new Set<string>();
  let hasChildProcessExec = false;

  walkAst(ast, (node) => {
    if (node.type === "ImportDeclaration") {
      const src = staticStringValue(node["source"]);
      if (src === "child_process" || src === "node:child_process") {
        const specs = Array.isArray(node["specifiers"]) ? node["specifiers"] : [];
        for (const spec of specs) {
          if (!isAstNode(spec) || !isAstNode(spec["local"])) continue;
          const localName = String(spec["local"]["name"] ?? "");
          if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") {
            childProcessNamespaces.add(localName);
          } else if (spec.type === "ImportSpecifier" && isAstNode(spec["imported"])) {
            const importedName = String(spec["imported"]["name"] ?? "");
            if (importedName === "exec" || importedName === "execSync") {
              hasChildProcessExec = true;
              execFunctions.add(localName);
            }
          }
        }
      }
      return;
    }

    if (node.type === "VariableDeclarator" && isAstNode(node["id"])) {
      const init = node["init"];

      // const cp = require("node:child_process"); or const { exec } = require("child_process");
      if (isAstNode(init) && init.type === "CallExpression") {
        const callee = getCalleeName(init["callee"]);
        if (callee === "require") {
          const arg0 = Array.isArray(init["arguments"]) ? staticStringValue(init["arguments"][0]) : null;
          if (arg0 === "child_process" || arg0 === "node:child_process") {
            if (node["id"].type === "Identifier" && typeof node["id"]["name"] === "string") {
              childProcessNamespaces.add(node["id"]["name"]);
            } else if (node["id"].type === "ObjectPattern" && Array.isArray(node["id"]["properties"])) {
              for (const prop of node["id"]["properties"]) {
                if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
                const keyName = getPropertyKeyName(prop);
                const valNode = prop["value"];
                if (
                  (keyName === "exec" || keyName === "execSync") &&
                  isAstNode(valNode) &&
                  valNode.type === "Identifier" &&
                  typeof valNode["name"] === "string"
                ) {
                  hasChildProcessExec = true;
                  execFunctions.add(valNode["name"]);
                }
              }
            }
          }
        } else if (
          hasChildProcessExec &&
          (callee === "promisify" || callee === "util.promisify") &&
          node["id"].type === "Identifier" &&
          typeof node["id"]["name"] === "string"
        ) {
          const arg0 = Array.isArray(init["arguments"]) ? getCalleeName(init["arguments"][0]) : null;
          if (arg0 && (execFunctions.has(arg0) || arg0.endsWith(".exec"))) {
            execFunctions.add(node["id"]["name"]);
          }
        }
      }

      if (node["id"].type === "Identifier" && typeof node["id"]["name"] === "string") {
        const varName = node["id"]["name"];
        if (isSanitizerCall(init)) sanitizedVars.add(varName);
        if (isInterpolatedTemplate(init) || isDynamicStringConcat(init)) dynamicSqlVars.add(varName);
      }
    }
  });

  return { childProcessNamespaces, execFunctions, sanitizedVars, dynamicSqlVars };
}

function isUnsafeSqlArgument(arg: unknown, dynamicSqlVars: ReadonlySet<string>): boolean {
  if (isInterpolatedTemplate(arg) || isDynamicStringConcat(arg)) return true;
  if (isAstNode(arg) && arg.type === "Identifier" && typeof arg["name"] === "string") {
    return dynamicSqlVars.has(arg["name"]);
  }
  return false;
}

function isChildProcessExecCall(
  callee: string,
  childProcessNamespaces: ReadonlySet<string>,
  execFunctions: ReadonlySet<string>,
): boolean {
  if (execFunctions.has(callee)) return true;
  const dot = callee.lastIndexOf(".");
  if (dot === -1) return false;
  const obj = callee.slice(0, dot);
  const prop = callee.slice(dot + 1);
  return childProcessNamespaces.has(obj) && (prop === "exec" || prop === "execSync");
}

function scanFileForSinks(file: ScannedFile, out: Finding[]): void {
  const ast = file.getAst();
  if (!ast) return;

  const { childProcessNamespaces, execFunctions, sanitizedVars, dynamicSqlVars } = collectFileContext(ast);

  walkAst(ast, (node) => {
    if (node.type === "CallExpression") {
      const callee = getCalleeName(node["callee"]);
      if (!callee) return;
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      if (args.length === 0) return;

      // 1. SQL string interpolation sinks
      if (SQL_UNSAFE_CALLEE_RE.test(callee) || callee === "sql.raw") {
        if (isUnsafeSqlArgument(args[0], dynamicSqlVars)) {
          const loc = getNodeLoc(node);
          out.push(
            createFinding(vdApp005InjectionSinks, {
              file: file.path,
              line: loc.line,
              ...(loc.column !== undefined ? { column: loc.column } : {}),
              snippet: lineSnippet(file, loc.line),
              why: `Dynamic SQL string interpolation passed to "${callee}()" allows SQL injection.`,
              remediation:
                'Use parameterized queries (e.g., "db.query(\'SELECT ... WHERE id = $1\', [id])") or safe tagged template helpers like "Prisma.sql`...`" / "sql`...`".',
            }),
          );
        }
        return;
      }

      // 2. Dynamic shell execution via child_process.exec / execSync
      if (isChildProcessExecCall(callee, childProcessNamespaces, execFunctions)) {
        const arg0 = args[0];
        if (staticStringValue(arg0) === null) {
          const loc = getNodeLoc(node);
          out.push(
            createFinding(vdApp005InjectionSinks, {
              file: file.path,
              line: loc.line,
              ...(loc.column !== undefined ? { column: loc.column } : {}),
              snippet: lineSnippet(file, loc.line),
              why: `Dynamic command string passed to "${callee}()" spawns a shell and risks command injection.`,
              remediation:
                'Replace shell-based "exec"/"execSync" with "execFile"/"execFileSync" (or "spawn") passing a fixed binary and an argument array.',
            }),
          );
        }
      }
      return;
    }

    // 3. Unsanitized dangerouslySetInnerHTML
    if (node.type === "JSXAttribute" && getPropertyKeyName(node) === "dangerouslySetInnerHTML") {
      const val = node["value"];
      if (!isAstNode(val) || val.type !== "JSXExpressionContainer") return;
      const expr = val["expression"];
      if (!isAstNode(expr) || expr.type !== "ObjectExpression" || !Array.isArray(expr["properties"])) return;

      for (const prop of expr["properties"]) {
        if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
        if (getPropertyKeyName(prop) !== "__html") continue;

        const htmlExpr = prop["value"];
        if (staticStringValue(htmlExpr) !== null) continue;
        if (isSanitizerCall(htmlExpr)) continue;
        if (isAstNode(htmlExpr) && htmlExpr.type === "Identifier" && sanitizedVars.has(String(htmlExpr["name"] ?? ""))) {
          continue;
        }

        const loc = getNodeLoc(node);
        out.push(
          createFinding(vdApp005InjectionSinks, {
            file: file.path,
            line: loc.line,
            ...(loc.column !== undefined ? { column: loc.column } : {}),
            snippet: lineSnippet(file, loc.line),
            why: "Non-literal HTML is rendered via dangerouslySetInnerHTML without HTML sanitization, exposing an XSS sink.",
            remediation:
              'Sanitize untrusted markup with "DOMPurify.sanitize(...)" or "sanitizeHtml(...)" before passing it to dangerouslySetInnerHTML, or render plain React text nodes.',
          }),
        );
      }
    }
  });
}

export const vdApp005InjectionSinks: Rule = {
  id: "VD-APP-005",
  title: "SQL interpolation, unsanitized dangerouslySetInnerHTML, or dynamic shell exec sink",
  severity: "high",
  category: "web-security",
  modes: ["app"],
  fileTags: ["js-ts"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const file of ctx.files) {
      if (file.tags.has("js-ts")) {
        scanFileForSinks(file, findings);
      }
    }
    return findings;
  },
};
