import type { Finding, Rule, ScannedFile } from "@vetdock/core";
import {
  getCalleeChain,
  getCalleeName,
  getNodeLoc,
  getPropertyKeyName,
  isAstNode,
  isDynamicStringConcat,
  isInterpolatedTemplate,
  lineSnippet,
  staticStringValue,
  templateQuasiTexts,
  walkAst,
  type AstNode,
} from "../utils/ast.js";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";
import { analyzePythonInjection } from "./python-injection.js";

/** Callees whose first argument is always raw SQL (or a raw SQL fragment). */
const SQL_RAW_CALLEE_RE =
  /(?:^|\.)(?:\$queryRawUnsafe|\$executeRawUnsafe)$|^sql\.raw$|\.(?:whereRaw|orWhereRaw|havingRaw|orHavingRaw|orderByRaw|groupByRaw|joinRaw|selectRaw|fromRaw)$/;
/** Generic names (`search.query`, `job.execute`) that are SQL sinks only when the text is SQL-shaped. */
const SQL_AMBIGUOUS_CALLEE_RE = /(?:^|\.)query$|\.(?:execute|raw|unsafe)$/;

const SQL_SHAPE_RE =
  /\bSELECT\b[\s\S]{1,2000}?\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+[\w."`]+\s+SET\b|\bDELETE\s+FROM\b|\bWHERE\s+[\w."`]+\s*(?:=|<|>|!=|\bIN\b|\bLIKE\b|\bIS\b)|\bORDER\s+BY\b|\b(?:DROP|CREATE|ALTER|TRUNCATE)\s+TABLE\b/i;

const SANITIZER_NAMES = new Set([
  "sanitize",
  "sanitizehtml",
  "xss",
  "purify",
  "cleanhtml",
  "escapehtml",
  "escape",
  "encode",
  "htmlescape",
]);

/** Shell-argument escapers: `shellEscape(x)`, `shellQuote(x)`, shell-quote's `quote([x])`, `escapeShellArg(x)`. */
const SHELL_ESCAPE_CALL_RE = /(?:^|\.)(?:shell[-_]?escape|shell[-_]?quote|escape[-_]?shell[-_]?arg|shq|quote)$/i;

/** Values a shell command may interpolate without being attacker-controlled. */
const TRUSTED_COMMAND_IDENTIFIERS: ReadonlySet<string> = new Set(["__dirname", "__filename"]);
const TRUSTED_COMMAND_MEMBERS: ReadonlySet<string> = new Set([
  "process.platform",
  "process.arch",
  "process.execPath",
  "process.pid",
]);
const TRUSTED_COMMAND_CALLS: ReadonlySet<string> = new Set([
  "process.cwd",
  "os.tmpdir",
  "os.homedir",
  "os.platform",
  "path.join",
  "path.resolve",
  "path.dirname",
  "path.basename",
  "join",
  "resolve",
  "dirname",
  "fileURLToPath",
  "JSON.stringify",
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
  // useMemo(() => DOMPurify.sanitize(raw), [raw])
  if (callee === "useMemo" || callee === "React.useMemo") {
    const fn = Array.isArray(node["arguments"]) ? node["arguments"][0] : undefined;
    return isAstNode(fn) && fn.type === "ArrowFunctionExpression" && isSanitizerCall(fn["body"]);
  }
  const lower = callee.toLowerCase();
  const seg = lastSegment(lower);
  return SANITIZER_NAMES.has(seg) || lower.includes("dompurify.sanitize") || lower.includes("sanitizehtml");
}

/** Static text of a template / concatenation with each dynamic part replaced by `?`. */
function staticSqlText(node: unknown): string {
  if (!isAstNode(node)) return "";
  const str = staticStringValue(node);
  if (str !== null) return str;
  if (node.type === "TemplateLiteral") return templateQuasiTexts(node).join(" ? ");
  if (node.type === "BinaryExpression" && node["operator"] === "+") {
    return `${staticSqlText(node["left"])} ? ${staticSqlText(node["right"])}`;
  }
  if (node.type === "TSAsExpression" || node.type === "TSNonNullExpression" || node.type === "ParenthesizedExpression") {
    return staticSqlText(node["expression"]);
  }
  return "";
}

function collectFileContext(ast: unknown): {
  childProcessNamespaces: Set<string>;
  execFunctions: Set<string>;
  sanitizedVars: Set<string>;
  dynamicSqlVars: Set<string>;
  constStrings: Set<string>;
  /** Variables initialised with `JSON.stringify(…)` (safe inside a JSON-LD script). */
  jsonVars: Set<string>;
} {
  const childProcessNamespaces = new Set<string>(["child_process", "childProcess"]);
  const execFunctions = new Set<string>(["execSync"]);
  const sanitizedVars = new Set<string>();
  const dynamicSqlVars = new Set<string>();
  const constStrings = new Set<string>();
  const jsonVars = new Set<string>();
  let hasChildProcessExec = false;

  walkAst(ast, (node, ancestors) => {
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

      // const exec = require("child_process").exec;
      if (
        isAstNode(init) &&
        init.type === "MemberExpression" &&
        isAstNode(init["object"]) &&
        init["object"].type === "CallExpression" &&
        getCalleeName(init["object"]["callee"]) === "require" &&
        node["id"].type === "Identifier" &&
        typeof node["id"]["name"] === "string"
      ) {
        const mod = Array.isArray(init["object"]["arguments"]) ? staticStringValue(init["object"]["arguments"][0]) : null;
        const prop = getCalleeName(init["property"]);
        if ((mod === "child_process" || mod === "node:child_process") && (prop === "exec" || prop === "execSync")) {
          hasChildProcessExec = true;
          execFunctions.add(node["id"]["name"]);
        }
      }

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
        if ((isInterpolatedTemplate(init) || isDynamicStringConcat(init)) && SQL_SHAPE_RE.test(staticSqlText(init))) {
          dynamicSqlVars.add(varName);
        }
        // Only `const`: a `let` string can be reassigned with request data later.
        const isConst = ancestors[ancestors.length - 1]?.["kind"] === "const";
        if (isConst && (staticStringValue(init) !== null || isTrustedCommandExpr(init, constStrings))) constStrings.add(varName);
        if (isJsonStringifyCall(init)) jsonVars.add(varName);
      }
    }
  });

  return { childProcessNamespaces, execFunctions, sanitizedVars, dynamicSqlVars, constStrings, jsonVars };
}

/** Static strings, file-level constants, and process / path values a request cannot influence. */
function isTrustedCommandExpr(node: unknown, constStrings: ReadonlySet<string>, depth = 0): boolean {
  if (!isAstNode(node) || depth > 20) return false;
  if (staticStringValue(node) !== null) return true;
  switch (node.type) {
    case "NumericLiteral":
      return true;
    case "Identifier":
      return typeof node["name"] === "string" && (constStrings.has(node["name"]) || TRUSTED_COMMAND_IDENTIFIERS.has(node["name"]));
    case "MemberExpression": {
      if (isAstNode(node["object"]) && node["object"].type === "MetaProperty") return true; // import.meta.url / dirname
      const name = getCalleeName(node);
      return name !== null && TRUSTED_COMMAND_MEMBERS.has(name);
    }
    case "CallExpression": {
      const callee = getCalleeName(node["callee"]);
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      if (callee !== null && SHELL_ESCAPE_CALL_RE.test(callee)) return true; // shellEscape(x), shellQuote(x), quote([x])
      return (
        callee !== null &&
        TRUSTED_COMMAND_CALLS.has(callee) &&
        args.every((arg) => isTrustedCommandExpr(arg, constStrings, depth + 1))
      );
    }
    case "TemplateLiteral":
      return Array.isArray(node["expressions"]) && node["expressions"].every((e) => isTrustedCommandExpr(e, constStrings, depth + 1));
    case "BinaryExpression":
      return (
        node["operator"] === "+" &&
        isTrustedCommandExpr(node["left"], constStrings, depth + 1) &&
        isTrustedCommandExpr(node["right"], constStrings, depth + 1)
      );
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      return isTrustedCommandExpr(node["expression"], constStrings, depth + 1);
    default:
      return false;
  }
}

function isUnsafeSqlArgument(arg: unknown, dynamicSqlVars: ReadonlySet<string>, requireSqlShape: boolean): boolean {
  if (isInterpolatedTemplate(arg) || isDynamicStringConcat(arg)) {
    return !requireSqlShape || SQL_SHAPE_RE.test(staticSqlText(arg));
  }
  if (isAstNode(arg) && arg.type === "Identifier" && typeof arg["name"] === "string") {
    return dynamicSqlVars.has(arg["name"]);
  }
  return false;
}

function jsxElementName(opening: AstNode | undefined): string | null {
  if (!opening || opening.type !== "JSXOpeningElement") return null;
  const name = opening["name"];
  return isAstNode(name) && name.type === "JSXIdentifier" && typeof name["name"] === "string" ? name["name"] : null;
}

/** `<script type="application/ld+json">` holds JSON data, not markup. */
function isJsonLdScriptElement(opening: AstNode | undefined): boolean {
  if (!opening || opening.type !== "JSXOpeningElement") return false;
  const name = opening["name"];
  if (!isAstNode(name) || name["name"] !== "script") return false;
  const attrs = Array.isArray(opening["attributes"]) ? opening["attributes"] : [];
  return attrs.some(
    (attr) =>
      isAstNode(attr) &&
      attr.type === "JSXAttribute" &&
      getPropertyKeyName(attr) === "type" &&
      staticStringValue(attr["value"]) === "application/ld+json",
  );
}

function isJsonStringifyCall(node: unknown): boolean {
  return isAstNode(node) && node.type === "CallExpression" && getCalleeName(node["callee"]) === "JSON.stringify";
}

interface HtmlSafety {
  readonly sanitizedVars: ReadonlySet<string>;
  /** File-level constants built only from string literals (`const THEME_SCRIPT = \`…${DARK}…\``). */
  readonly constStrings: ReadonlySet<string>;
  readonly jsonVars: ReadonlySet<string>;
}

/** `INLINE_THEME_SCRIPT`: SCREAMING_SNAKE_CASE names are build-time constants by convention, often imported. */
const CONSTANT_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

function isSafeHtmlExpr(node: unknown, safety: HtmlSafety, jsonLd: boolean, depth = 0): boolean {
  if (!isAstNode(node) || depth > 20) return false;
  if (staticStringValue(node) !== null || isSanitizerCall(node)) return true;
  if (node.type === "Identifier") {
    const name = String(node["name"] ?? "");
    return (
      safety.sanitizedVars.has(name) ||
      safety.constStrings.has(name) ||
      CONSTANT_NAME_RE.test(name) ||
      (jsonLd && safety.jsonVars.has(name))
    );
  }
  if (node.type === "TemplateLiteral") {
    const exprs = Array.isArray(node["expressions"]) ? node["expressions"] : [];
    return exprs.every((e) => {
      if (!isAstNode(e)) return false;
      if (e.type === "Identifier") {
        const name = String(e["name"] ?? "");
        return safety.constStrings.has(name) || CONSTANT_NAME_RE.test(name);
      }
      // `${META_THEME_COLORS.dark}`: a property of a SCREAMING_SNAKE_CASE constant.
      if (e.type === "MemberExpression") {
        const root = (getCalleeName(e) ?? "").split(".")[0] ?? "";
        return CONSTANT_NAME_RE.test(root);
      }
      return false;
    });
  }
  if (node.type === "ConditionalExpression") {
    return (
      isSafeHtmlExpr(node["consequent"], safety, jsonLd, depth + 1) &&
      isSafeHtmlExpr(node["alternate"], safety, jsonLd, depth + 1)
    );
  }
  if (node.type === "LogicalExpression") {
    return (
      isSafeHtmlExpr(node["left"], safety, jsonLd, depth + 1) &&
      isSafeHtmlExpr(node["right"], safety, jsonLd, depth + 1)
    );
  }
  if (node.type === "CallExpression") {
    // JSON.stringify(data).replace(/</g, "\\u003c") escapes every tag opener.
    const callee = node["callee"];
    if (
      isAstNode(callee) &&
      callee.type === "MemberExpression" &&
      getCalleeName(callee["property"]) === "replace" &&
      isJsonStringifyCall(callee["object"])
    ) {
      return true;
    }
    if (jsonLd && isJsonStringifyCall(node)) return true;
  }
  return false;
}

/** `req.body.x`, `request.query.y`, `ctx.request.body` anywhere inside the expression. */
function containsRequestData(node: unknown): boolean {
  let found = false;
  walkAst(node, (child) => {
    if (found) return false;
    if (child.type === "MemberExpression") {
      const name = getCalleeName(child) ?? "";
      if (/^(?:req|request|ctx\.request|event)\.(?:body|query|params|headers|cookies)\b/.test(name)) {
        found = true;
        return false;
      }
    }
  });
  return found;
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

  const { childProcessNamespaces, execFunctions, sanitizedVars, dynamicSqlVars, constStrings, jsonVars } =
    collectFileContext(ast);
  const htmlSafety: HtmlSafety = { sanitizedVars, constStrings, jsonVars };

  walkAst(ast, (node, ancestors) => {
    if (node.type === "CallExpression") {
      // Builder chains (`knex("users").whereRaw(...)`) have no plain dotted name; use the chain.
      const callee = getCalleeName(node["callee"]) ?? (getCalleeChain(node["callee"]).join(".") || null);
      if (!callee) return;
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      if (args.length === 0) return;

      // 0. eval() / new Function() / vm.run* on request data (server-side JS injection)
      if (/^(?:eval|Function|vm\.runIn(?:New|This)?Context|vm\.runInContext)$/.test(callee) && containsRequestData(args[0])) {
        const loc = getNodeLoc(node);
        out.push(
          createFinding(vdApp005InjectionSinks, {
            file: file.path,
            line: loc.line,
            ...(loc.column !== undefined ? { column: loc.column } : {}),
            snippet: lineSnippet(file, loc.line),
            severity: "critical",
            why: `Request data is passed to ${callee}(), so anyone can run JavaScript on your server.`,
            remediation: "Parse the value explicitly (Number(), parseInt(), JSON.parse()) instead of evaluating it as code.",
          }),
        );
        return;
      }

      // 1. SQL string interpolation sinks
      const rawSql = SQL_RAW_CALLEE_RE.test(callee);
      if (rawSql || SQL_AMBIGUOUS_CALLEE_RE.test(callee)) {
        if (isUnsafeSqlArgument(args[0], dynamicSqlVars, !rawSql)) {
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
        if (!isTrustedCommandExpr(arg0, constStrings)) {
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

    // 4. MongoDB $where built from a string at runtime (NoSQL injection)
    if (
      (node.type === "ObjectProperty" || node.type === "Property") &&
      getPropertyKeyName(node) === "$where" &&
      (isInterpolatedTemplate(node["value"]) || isDynamicStringConcat(node["value"]))
    ) {
      const loc = getNodeLoc(node);
      out.push(
        createFinding(vdApp005InjectionSinks, {
          file: file.path,
          line: loc.line,
          ...(loc.column !== undefined ? { column: loc.column } : {}),
          snippet: lineSnippet(file, loc.line),
          why: "A MongoDB $where clause is built from a string at runtime. $where runs as JavaScript inside the database, so user input can change the query or run code.",
          remediation: "Replace $where with normal query operators ({ userId: id, stocks: { $gt: threshold } }) and validate input types.",
        }),
      );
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
        const opening = ancestors[ancestors.length - 1];
        // <style> content is CSS (e.g. shadcn/ui's chart theme variables), not an HTML/script sink.
        if (jsxElementName(opening) === "style") continue;
        const jsonLd = isJsonLdScriptElement(opening);
        if (isSafeHtmlExpr(htmlExpr, htmlSafety, jsonLd)) continue;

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

/** Task-runner configs run on a developer machine with developer input, not request data. */
const BUILD_SCRIPT_RE = /(?:^|\/)(?:Gruntfile|gulpfile|Jakefile|webpack\.config|rollup\.config|vite\.config|esbuild\.config)\.[cm]?[jt]s$/i;

export const vdApp005InjectionSinks: Rule = {
  id: "VD-APP-005",
  title: "SQL interpolation, unsanitized dangerouslySetInnerHTML, or dynamic shell exec sink",
  severity: "high",
  category: "web-security",
  modes: ["app"],
  fileTags: ["js-ts", "python"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const file of ctx.files) {
      if (isTestOrFixturePath(file.path) || BUILD_SCRIPT_RE.test(file.path)) continue;
      if (file.tags.has("js-ts")) {
        scanFileForSinks(file, findings);
      } else if (file.tags.has("python")) {
        for (const hit of analyzePythonInjection(file)) {
          findings.push(
            createFinding(vdApp005InjectionSinks, {
              file: file.path,
              line: hit.line,
              snippet: lineSnippet(file, hit.line),
              why: hit.why,
              remediation: hit.remediation,
              ...(hit.severity ? { severity: hit.severity } : {}),
            }),
          );
        }
      }
    }
    return findings;
  },
};
