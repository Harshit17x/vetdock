import { describe, expect, it } from "vitest";
import { createLazyAstGetter, isJsTsPath, JS_TS_EXTENSIONS } from "../src/index.js";

describe("isJsTsPath", () => {
  it("recognizes all configured JS/TS extensions case-insensitively", () => {
    expect(JS_TS_EXTENSIONS.size).toBe(8);
    for (const filePath of [
      "index.js",
      "Card.jsx",
      "handler.ts",
      "Page.tsx",
      "mod.mjs",
      "mod.cjs",
      "mod.mts",
      "mod.cts",
      "src\\App.TSX",
    ]) {
      expect(isJsTsPath(filePath)).toBe(true);
    }
  });

  it("rejects non-JS/TS files, extensionless files, and dotfiles", () => {
    for (const filePath of ["README.md", "schema.sql", "main.py", "mcp.json", ".env", ".ts", "Makefile"]) {
      expect(isJsTsPath(filePath)).toBe(false);
    }
  });
});

describe("createLazyAstGetter", () => {
  it("parses valid TSX and caches the exact AST instance across repeated calls", () => {
    const source = `
      import type { FC } from "react";
      export const Badge: FC<{ label: string }> = ({ label }) => (
        <span data-testid="badge">{label}</span>
      );
    `;
    const getAst = createLazyAstGetter(source, "src/components/Badge.tsx");
    const first = getAst();
    const second = getAst();

    expect(first).not.toBeNull();
    expect(first?.type).toBe("File");
    expect(first?.program.body.length).toBeGreaterThan(0);
    expect(first?.errors).toEqual([]);
    expect(second).toBe(first);
  });

  it("parses angle-bracket type assertions in .ts files without JSX ambiguity", () => {
    const source = `
      export function readWidth(el: unknown): number {
        return (<HTMLElement>el).offsetWidth;
      }
    `;
    const ast = createLazyAstGetter(source, "src/dom.ts")();
    expect(ast).not.toBeNull();
    expect(ast?.errors).toEqual([]);
  });

  it("parses .d.ts declarations, CommonJS top-level returns, and JS decorators", () => {
    const dts = createLazyAstGetter("export declare function scan(root: string): Promise<void>;", "types/api.d.ts")();
    expect(dts).not.toBeNull();
    expect(dts?.errors).toEqual([]);

    const cjs = createLazyAstGetter("if (!process.env.CI) return; module.exports = { ok: true };", "scripts/check.cjs")();
    expect(cjs).not.toBeNull();
    expect(cjs?.errors).toEqual([]);

    const decorated = createLazyAstGetter("@sealed class Service { run() {} }", "src/service.js")();
    expect(decorated).not.toBeNull();
    expect(decorated?.errors).toEqual([]);
  });

  it("recovers partially invalid syntax with populated ast.errors", () => {
    const recoverable = `
      function f() { break; }
      export const safeValue = 42;
    `;
    const ast = createLazyAstGetter(recoverable, "src/recoverable.ts")();
    expect(ast).not.toBeNull();
    expect(ast?.errors?.length).toBeGreaterThan(0);
    expect(ast?.program.body.length).toBe(2);
  });

  it("returns null without throwing for non-JS/TS files and caches null on unparseable inputs", () => {
    const nonJs = createLazyAstGetter("SELECT * FROM users;", "migrations/001.sql");
    expect(nonJs()).toBeNull();
    expect(nonJs()).toBeNull();

    const unrecoverable = createLazyAstGetter("const incomplete = ;", "src/unrecoverable.ts");
    expect(() => unrecoverable()).not.toThrow();
    expect(unrecoverable()).toBeNull();
    expect(unrecoverable()).toBeNull();

    const deeplyNested = "(".repeat(6000) + "1" + ")".repeat(6000);
    const getBroken = createLazyAstGetter(deeplyNested, "src/pathological.js");
    expect(() => getBroken()).not.toThrow();
    expect(getBroken()).toBeNull();

    const invalidArg = createLazyAstGetter(null as unknown as string, "src/app.ts");
    expect(invalidArg()).toBeNull();
  });
});
