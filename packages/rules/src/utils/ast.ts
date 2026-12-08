import type { ScannedFile } from "@vetdock/core";

export interface AstLocPoint {
  readonly line: number;
  readonly column: number;
}

export interface AstLoc {
  readonly start: AstLocPoint;
  readonly end?: AstLocPoint;
}

export interface AstNode {
  readonly type: string;
  readonly loc?: AstLoc | null;
  readonly [key: string]: unknown;
}

const SKIP_KEYS = new Set(["type", "loc", "start", "end", "extra", "comments", "tokens", "errors"]);

export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

/**
 * Depth-first AST traversal that skips location/token metadata and prevents cycles.
 */
export function walkAst(
  root: unknown,
  visitor: (node: AstNode, ancestors: readonly AstNode[]) => boolean | void,
): void {
  if (!isAstNode(root)) return;
  const seen = new WeakSet<object>();
  const ancestors: AstNode[] = [];

  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!isAstNode(current) || seen.has(current)) return;
    seen.add(current);

    const descend = visitor(current, ancestors);
    if (descend === false) return;

    ancestors.push(current);
    for (const key of Object.keys(current)) {
      if (SKIP_KEYS.has(key)) continue;
      const child = current[key];
      if (child !== null && typeof child === "object") {
        visit(child);
      }
    }
    ancestors.pop();
  };

  visit(root);
}

/** Returns 1-indexed line and 1-indexed column (SARIF convention). */
export function getNodeLoc(node: AstNode): { line: number; column?: number } {
  const start = node.loc?.start;
  if (!start || typeof start.line !== "number" || start.line < 1) {
    return { line: 1 };
  }
  const column = typeof start.column === "number" && start.column >= 0 ? start.column + 1 : undefined;
  return column !== undefined ? { line: start.line, column } : { line: start.line };
}

/** Extracts dotted identifier/member name, unwrapping optional chaining and TS assertions. */
export function getCalleeName(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  switch (node.type) {
    case "Identifier":
      return typeof node["name"] === "string" ? node["name"] : null;
    case "ThisExpression":
      return "this";
    case "Super":
      return "super";
    case "ChainExpression":
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      return getCalleeName(node["expression"]);
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const obj = getCalleeName(node["object"]);
      if (node["computed"] === true) {
        const propStr = staticStringValue(node["property"]);
        return obj && propStr ? `${obj}.${propStr}` : null;
      }
      const prop = node["property"];
      const propName =
        isAstNode(prop) && prop.type === "Identifier" && typeof prop["name"] === "string"
          ? prop["name"]
          : null;
      return obj && propName ? `${obj}.${propName}` : null;
    }
    default:
      return null;
  }
}

/**
 * Property / identifier names along a callee chain, looking through intermediate
 * calls, awaits, and TS casts: `supabase.from("t").insert` -> ["supabase", "from", "insert"],
 * `(await createClient()).auth.getUser` -> ["createClient", "auth", "getUser"].
 * Computed members with non-static keys contribute an empty string.
 */
export function getCalleeChain(node: unknown): string[] {
  const out: string[] = [];
  let current: unknown = node;
  for (let guard = 0; guard < 64 && isAstNode(current); guard++) {
    switch (current.type) {
      case "Identifier":
        out.unshift(typeof current["name"] === "string" ? current["name"] : "");
        return out;
      case "ThisExpression":
        out.unshift("this");
        return out;
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const prop = current["property"];
        const name =
          current["computed"] === true
            ? staticStringValue(prop)
            : isAstNode(prop) && prop.type === "Identifier" && typeof prop["name"] === "string"
              ? prop["name"]
              : null;
        out.unshift(name ?? "");
        current = current["object"];
        break;
      }
      case "CallExpression":
      case "OptionalCallExpression":
      case "NewExpression":
        current = current["callee"];
        break;
      case "AwaitExpression":
        current = current["argument"];
        break;
      case "ChainExpression":
      case "TSAsExpression":
      case "TSTypeAssertion":
      case "TSNonNullExpression":
      case "ParenthesizedExpression":
        current = current["expression"];
        break;
      default:
        return out;
    }
  }
  return out;
}

/** Unwraps TS casts/parentheses and returns a static string when determinable. */
export function staticStringValue(node: unknown): string | null {
  if (!isAstNode(node)) return null;
  switch (node.type) {
    case "StringLiteral":
      return typeof node["value"] === "string" ? node["value"] : null;
    case "TemplateLiteral": {
      const exprs = node["expressions"];
      const quasis = node["quasis"];
      if (!Array.isArray(exprs) || exprs.length > 0 || !Array.isArray(quasis)) return null;
      return quasis
        .map((q) => {
          const value = isAstNode(q) ? (q["value"] as { cooked?: unknown; raw?: unknown } | undefined) : undefined;
          if (typeof value?.cooked === "string") return value.cooked;
          return typeof value?.raw === "string" ? value.raw : "";
        })
        .join("");
    }
    case "BinaryExpression": {
      if (node["operator"] !== "+") return null;
      const left = staticStringValue(node["left"]);
      const right = staticStringValue(node["right"]);
      return left !== null && right !== null ? left + right : null;
    }
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "ParenthesizedExpression":
      return staticStringValue(node["expression"]);
    default:
      return null;
  }
}

/** Cooked (or raw) text of each TemplateLiteral quasi; `value` is a plain `{ raw, cooked }` object, not a node. */
export function templateQuasiTexts(node: unknown): string[] {
  if (!isAstNode(node) || node.type !== "TemplateLiteral" || !Array.isArray(node["quasis"])) return [];
  return node["quasis"].map((q) => {
    const value = isAstNode(q) ? (q["value"] as { cooked?: unknown; raw?: unknown } | undefined) : undefined;
    if (typeof value?.cooked === "string") return value.cooked;
    return typeof value?.raw === "string" ? value.raw : "";
  });
}

/** Returns true if the node is a TemplateLiteral with at least one interpolated expression. */
export function isInterpolatedTemplate(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return isInterpolatedTemplate(node["expression"]);
  }
  return (
    node.type === "TemplateLiteral" &&
    Array.isArray(node["expressions"]) &&
    node["expressions"].length > 0
  );
}

/** Returns true if the node is a string concatenation `+` where at least one side is dynamic. */
export function isDynamicStringConcat(node: unknown): boolean {
  if (!isAstNode(node) || node.type !== "BinaryExpression" || node["operator"] !== "+") {
    return false;
  }
  return staticStringValue(node) === null && containsStringLiteral(node);
}

function containsStringLiteral(node: unknown): boolean {
  if (!isAstNode(node)) return false;
  if (node.type === "StringLiteral" || node.type === "TemplateLiteral") return true;
  if (node.type === "BinaryExpression" && node["operator"] === "+") {
    return containsStringLiteral(node["left"]) || containsStringLiteral(node["right"]);
  }
  return false;
}

/** Extracts property key name from an ObjectProperty or JSXAttribute. */
export function getPropertyKeyName(prop: AstNode): string | null {
  if (prop.type === "JSXAttribute") {
    const name = prop["name"];
    if (isAstNode(name) && name.type === "JSXIdentifier" && typeof name["name"] === "string") {
      return name["name"];
    }
    return null;
  }
  if (prop.type === "ObjectProperty" || prop.type === "PropertyDefinition" || prop.type === "ClassProperty") {
    const key = prop["key"];
    if (prop["computed"] === true) return staticStringValue(key);
    if (isAstNode(key) && key.type === "Identifier" && typeof key["name"] === "string") {
      return key["name"];
    }
    return staticStringValue(key);
  }
  return null;
}

/** Returns trimmed single-line snippet for 1-indexed line number. */
export function lineSnippet(file: ScannedFile, line: number): string {
  const raw = file.lines[line - 1] ?? "";
  return raw.trim();
}
