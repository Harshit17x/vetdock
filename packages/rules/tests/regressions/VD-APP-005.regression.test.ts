import { describe, expect, it } from "vitest";
import { vdApp005InjectionSinks } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const file = (path: string, ...lines: string[]) => makeFile(path, lines.join("\n"));
const run = (...files: ReturnType<typeof makeFile>[]) => vdApp005InjectionSinks.run(makeCtx(files));

describe("VD-APP-005 Phase 4 regressions", () => {
  describe("false positives fixed", () => {
    it("treats constants, __dirname/path.join, and process values passed to exec as static", () => {
      const findings = run(
        file(
          "src/server/build.ts",
          'import { execSync, exec } from "node:child_process";',
          'import path from "node:path";',
          'const GIT_STATUS = "git status --porcelain";',
          "const BUILD = `node ${path.join(__dirname, 'scripts', 'build.js')}`;",
          "export function run() {",
          "  execSync(GIT_STATUS);",
          "  execSync(BUILD);",
          "  exec(`node ${process.execPath} --version`);",
          "  execSync(`ls ${process.cwd()}`);",
          "}",
        ),
      );
      expect(findings).toEqual([]);
    });

    it("allows JSON-LD script tags, escaped JSON, memoized/conditional sanitizer output", () => {
      const findings = run(
        file(
          "src/app/page.tsx",
          "export default function Page({ data, raw, html }) {",
          "  const clean = useMemo(() => DOMPurify.sanitize(raw), [raw]);",
          "  return (",
          "    <>",
          '      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data) }} />',
          "      <div dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\\\u003c') }} />",
          "      <div dangerouslySetInnerHTML={{ __html: clean }} />",
          '      <div dangerouslySetInnerHTML={{ __html: html ? DOMPurify.sanitize(html) : "" }} />',
          "    </>",
          "  );",
          "}",
        ),
      );
      expect(findings).toEqual([]);
    });

    it("ignores non-SQL `.query()` / `.execute()` templates and test files", () => {
      const findings = run(
        file(
          "src/lib/search.ts",
          "export async function find(term: string, jobId: string) {",
          "  await searchIndex.query(`title:${term} AND published:true`);",
          "  await workflow.execute(`nightly-${jobId}`);",
          "  const greeting = `Hello ${term}`;",
          "  return db.query(greeting);",
          "}",
        ),
        file(
          "src/db/queries.test.ts",
          "it('runs', async () => { await db.query(`DELETE FROM users WHERE id = ${id}`); });",
        ),
      );
      expect(findings).toEqual([]);
    });
  });

  describe("detection gaps closed", () => {
    it("flags knex *Raw fragments, postgres.js sql.unsafe, and SQL built in a variable", () => {
      const findings = run(
        file(
          "src/db/raw.ts",
          "export async function q(id: string, col: string) {",
          "  await knex('users').whereRaw(`id = ${id}`);",
          "  await sql.unsafe(`SELECT * FROM users WHERE id = ${id}`);",
          "  const stmt = `UPDATE users SET ${col} = 1 WHERE id = ` + id;",
          "  await pool.query(stmt);",
          "  await conn.execute(`DELETE FROM sessions WHERE token = '${id}'`);",
          "}",
        ),
      );
      expect(findings.map((f) => f.line)).toEqual([2, 3, 5, 6]);
    });

    it("still flags request-controlled exec input and JSON.stringify outside a JSON-LD script", () => {
      const findings = run(
        file(
          "src/server/git.ts",
          'import { execSync } from "node:child_process";',
          "export function checkout(branch: string) { execSync(`git checkout ${branch}`); }",
        ),
        file(
          "src/components/Debug.tsx",
          "export const Debug = ({ user }) => <pre dangerouslySetInnerHTML={{ __html: JSON.stringify(user) }} />;",
        ),
      );
      expect(findings).toHaveLength(2);
    });
  });
});
