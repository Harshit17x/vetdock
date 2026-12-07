/**
 * Lazy, cached, crash-proof JS/TS parsing on top of `@babel/parser`.
 *
 * The plugin set depends on the file extension, because a single shared set
 * silently drops valid code: with `jsx` on, a `.ts` file that uses an
 * angle-bracket assertion (`<any>window`) is read as an unterminated JSX tag
 * and fails to parse, so every AST rule would skip that file. Each extension
 * gets a primary plugin set that matches its real grammar, then one more
 * lenient set if the primary parse throws:
 *
 *   .ts .mts .cts       typescript             -> typescript + jsx
 *   .d.ts .d.mts .d.cts typescript (dts mode)  -> typescript
 *   .tsx                typescript + jsx
 *   .js .jsx .mjs .cjs  jsx                    -> typescript + jsx
 *                       (the fallback covers TS/Flow-style annotations in .js)
 *
 * `decorators-legacy` is always enabled. Every attempt uses
 * `sourceType: "unambiguous"` and `errorRecovery: true`.
 */

import { parse, type ParserOptions, type ParserPlugin } from "@babel/parser";
import type { JsAst } from "../types.js";

export const JS_TS_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

type PluginSet = readonly ParserPlugin[];

const JS: PluginSet = ["jsx", "decorators-legacy"];
const TS: PluginSet = ["typescript", "decorators-legacy"];
const TSX: PluginSet = ["typescript", "jsx", "decorators-legacy"];
const DTS: PluginSet = [["typescript", { dts: true }], "decorators-legacy"];

const BASE_OPTIONS: Readonly<ParserOptions> = Object.freeze({
  sourceType: "unambiguous",
  errorRecovery: true,
  // CommonJS modules may `return` at top level; Node wraps them in a function.
  allowReturnOutsideFunction: true,
});

const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;

/** Lower-cased basename of a POSIX or Windows-style path. */
function baseName(filePath: string): string {
  const cut = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return filePath.slice(cut + 1).toLowerCase();
}

/** Extension including the dot (`".ts"`), lower-cased; `""` for none or dotfiles. */
function extensionOf(base: string): string {
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

/** True when `filePath` has a JS/TS extension that `createLazyAstGetter` will parse. */
export function isJsTsPath(filePath: string): boolean {
  return JS_TS_EXTENSIONS.has(extensionOf(baseName(filePath)));
}

/** Ordered plugin sets to try, or `null` when the file is not JS/TS. */
function parseAttemptsFor(filePath: string): readonly PluginSet[] | null {
  const base = baseName(filePath);
  switch (extensionOf(base)) {
    case ".ts":
    case ".mts":
    case ".cts":
      return DECLARATION_FILE_RE.test(base) ? [DTS, TS] : [TS, TSX];
    case ".tsx":
      return [TSX];
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return [JS, TSX];
    default:
      return null;
  }
}

function parseWithFallback(content: string, attempts: readonly PluginSet[]): JsAst | null {
  for (const plugins of attempts) {
    try {
      // Recoverable errors are collected in `ast.errors`; only unrecoverable
      // ones throw. Stack overflows on pathologically nested input throw
      // RangeError, which is also caught here.
      return parse(content, { ...BASE_OPTIONS, plugins: [...plugins] });
    } catch {
      // Try the next, more lenient plugin set.
    }
  }
  return null;
}

const alwaysNull = (): null => null;

/**
 * Returns a getter that parses `content` on first call and caches the result,
 * `null` included, so later calls from other rules cost nothing.
 *
 * - Non-JS/TS paths get a constant `() => null` and are never parsed.
 * - Partially invalid sources return a recovered AST with `ast.errors` populated.
 * - Unparseable sources return `null`. The getter never throws.
 */
export function createLazyAstGetter(content: string, filePath: string): () => JsAst | null {
  if (typeof content !== "string" || typeof filePath !== "string") return alwaysNull;
  const attempts = parseAttemptsFor(filePath);
  if (attempts === null) return alwaysNull;

  let parsed = false;
  let cached: JsAst | null = null;
  return () => {
    if (!parsed) {
      cached = parseWithFallback(content, attempts);
      parsed = true;
    }
    return cached;
  };
}
