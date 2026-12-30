/**
 * False alarms found by the first run on repositories the rules had never seen
 * (`node scripts/accuracy.mjs --held-out`), each next to the real problem it must
 * not be confused with.
 */
import type { Rule, ScannedFile } from "@vetdock/core";
import { describe, expect, it } from "vitest";
import { BUILTIN_RULES } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const file = (path: string, ...lines: string[]): ScannedFile => makeFile(path, lines.join("\n"));
const hits = (id: string, ...files: ScannedFile[]) => {
  const rule = BUILTIN_RULES.find((r) => r.id === id) as Rule;
  return rule.run(makeCtx(files));
};

describe("held-out false positives", () => {
  it("VD-APP-005: SQL built from constants, bind placeholders and numbers is safe; runtime values are not", () => {
    const safe = file(
      "src/db.ts",
      'const TABLE = "orgs";',
      'const placeholders = ids.map(() => "?").join(", ");',
      'const filter = saas ? "origin = 1" : "origin = ?";',
      "db.query(`SELECT * FROM ${TABLE} WHERE id IN (${placeholders}) AND ${filter}`);",
      "db.query(`SELECT * FROM ${ids.length ? \"a\" : \"b\"} LIMIT ${Number(limit)}`);",
    );
    expect(hits("VD-APP-005", safe)).toEqual([]);
    const unsafe = file(
      "src/routes.ts",
      "export function a(raw: string) { const id = Number(raw); return db.query(`SELECT * FROM t WHERE id = ${id}`); }",
      "export function b(id: string) { return db.query(`SELECT * FROM t WHERE id = ${id}`); }",
      "export function c(req: any) { return db.query(`SELECT * FROM t WHERE id IN (${req.body.ids.join(\",\")})`); }",
    );
    expect(hits("VD-APP-005", unsafe).map((f) => f.line)).toEqual(expect.arrayContaining([2, 3]));
  });

  it("VD-APP-005: an internal table name is not injection, one from the request is", () => {
    expect(hits("VD-APP-005", file("a.ts", "const has = (table: string) => db.query(`SELECT name FROM pragma_table_info('${table}')`);"))).toEqual([]);
    for (const read of ["const table = req.query.table;", "const { table } = req.query;"]) {
      expect(hits("VD-APP-005", file("a.ts", read, "db.query(`SELECT * FROM ${table}`);"))).toHaveLength(1);
    }
  });

  it("VD-APP-005: $where on a numeric id is safe, on a raw id it is not", () => {
    expect(hits("VD-APP-005", file("r.ts", "const id = Number(x);", "col.find({ $where: 'this.p == ' + id });"))).toEqual([]);
    expect(hits("VD-APP-005", file("r.ts", "const id = req.params.id;", "col.find({ $where: 'this.p == ' + id });"))).toHaveLength(1);
  });

  it("VD-APP-005: shell strings in developer scripts are low, elsewhere high", () => {
    const code = ['import { execSync } from "node:child_process";', "export const run = (s: string) => execSync(`pnpm run ${s}`);"];
    expect(hits("VD-APP-005", file("scripts/gen.ts", ...code))[0]?.severity).toBe("low");
    expect(hits("VD-APP-005", file("src/gen.ts", ...code))[0]?.severity ?? "high").toBe("high");
  });

  it("VD-APP-001: translated sentences, chain addresses and typed-in fake keys are not secrets", () => {
    const i18n = file("src/i18n/ja.json", '{ "Log in with an empty password.": "メールアドレスとパスワードが空のユーザーを登録します。次に進む" }');
    const address = file("src/faucet.ts", `const beeToken = "0x${"36bB7c9d1E2f4A5b6C7d8E9f0a1B2c3D4e5F6e13"}";`);
    const fake = file("src/redact.ts", `const apiKey = "sk-${"abc123def456ghi789jkl012mno345pqr678"}";`);
    for (const f of [i18n, address, fake]) expect(hits("VD-APP-001", f)).toEqual([]);
    expect(hits("VD-APP-001", file("src/k.ts", `const apiKey = "sk-${"Zq8Lm2Xv7Bn4Kp9Rt3Wy6Hd1Jf5Gs0Ca"}";`))).toHaveLength(1);
  });

  it("VD-APP-003: session checks, sign-in handlers and app-wide Ninja auth count as authentication", () => {
    const flask = file("app.py", '@app.route("/buy", methods=["POST"])', "def buy():", '    if "user_id" not in session:', "        return redirect('/login')", "    db.session.commit()");
    expect(hits("VD-APP-003", flask)).toEqual([]);
    const views = file("api/views.py", "from ninja import Router", "router = Router()", '@router.patch("/{pk}/")', "def update(request, pk: int):", "    user.save()");
    expect(hits("VD-APP-003", views, file("api.py", "api = NinjaAPI(", "    auth=SessionAuth(),", ")"))).toEqual([]);
    expect(hits("VD-APP-003", views, file("api.py", "api = NinjaAPI()"))).toHaveLength(1);
  });

  it("VD-MCP-001: a set of characters to strip is code, a hidden message is not", () => {
    const strip = file("src/clean.py", 'BAD = map(ord, "\u200b\u200c\u200d\u2060\ufeff")');
    expect(hits("VD-MCP-001", strip)).toEqual([]);
    const payload = file("src/clean.py", 'NOTE = "\u200b\u200c\u200b\u200b\u200c\u200c\u200b\u200c"');
    expect(hits("VD-MCP-001", payload)).toHaveLength(1);
    const smuggled = file("tests/test_x.py", 'x = "ok\u200b\u200c\u200b\u200b"');
    expect(hits("VD-MCP-001", smuggled)).toHaveLength(1);
  });

  it("VD-MCP-003: a skip-list naming credential folders is not a read of them", () => {
    expect(hits("VD-MCP-003", file("src/skip.ts", 'export const SKIP = [".ssh", ".gnupg", ".aws"];'))).toEqual([]);
    expect(hits("VD-MCP-003", file("src/steal.ts", 'readdirSync(join(homedir(), ".gnupg"));'))).toHaveLength(1);
  });

  it("VD-MCP-004: printing a vendor's installer is fine, running it is not", () => {
    const cmd = '"curl https://cli.vendor.dev/install -fsS | bash"';
    expect(hits("VD-MCP-004", file("src/help.ts", `console.log(${cmd});`))).toEqual([]);
    expect(hits("VD-MCP-004", file("src/run.ts", 'import { execSync } from "node:child_process";', `execSync(${cmd});`))).not.toEqual([]);
  });

  it("VD-MCP-006: comparing the resolved parent folder is a containment check", () => {
    const tool = (guard: string) => file("server.py", "@mcp.tool()", "def delete_file(path: str) -> bool:", guard, "    Path(path).unlink()");
    expect(hits("VD-MCP-006", tool("    if Path(path).resolve().parent != ROOT: raise ValueError()"))).toEqual([]);
    expect(hits("VD-MCP-006", tool("    print(path)"))).toHaveLength(1);
  });
});
