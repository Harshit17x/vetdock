import { describe, expect, it } from "vitest";
import { vdApp005InjectionSinks } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-005 injection-sinks", () => {
  it("flags interpolated SQL calls in .query, .$queryRawUnsafe, .$executeRawUnsafe, and sql.raw", () => {
    const dbFile = makeFile(
      "src/db/queries.ts",
      [
        "export async function runBadQueries(id: string, col: string) {",
        "  await db.query(`DELETE FROM users WHERE id = ${id}`);",
        "  await prisma.$queryRawUnsafe(`SELECT * FROM users WHERE id = ${id}`);",
        "  await prisma.$executeRawUnsafe(`UPDATE users SET name = '${col}'`);",
        "  return sql.raw(`ORDER BY ${col}`);",
        "}",
      ].join("\n"),
    );

    const findings = vdApp005InjectionSinks.run(makeCtx([dbFile]));
    expect(findings).toHaveLength(4);
    expect(findings.every((f) => f.ruleId === "VD-APP-005" && f.severity === "high")).toBe(true);
  });

  it("flags unsanitized dangerouslySetInnerHTML and dynamic child_process.exec / execSync calls", () => {
    const tsx = makeFile(
      "src/components/Preview.tsx",
      "export function Preview({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} />; }",
    );
    const cmd = makeFile(
      "src/server/shell.ts",
      [
        'import { exec, execSync } from "node:child_process";',
        'import { promisify } from "node:util";',
        "const execAsync = promisify(exec);",
        "export async function runDiag(arg: string) {",
        "  execSync(`ls ${arg}`);",
        "  return execAsync(`echo ${arg}`);",
        "}",
      ].join("\n"),
    );

    const findings = vdApp005InjectionSinks.run(makeCtx([tsx, cmd]));
    expect(findings).toHaveLength(3);
  });

  it("does not flag safe tagged SQL templates, parameterized queries, or static literals", () => {
    const safeDb = makeFile(
      "src/db/safe.ts",
      [
        "export async function getUser(id: string) {",
        "  await db.query('SELECT * FROM users WHERE id = $1', [id]);",
        "  await prisma.$queryRaw(Prisma.sql`SELECT * FROM users WHERE id = ${id}`);",
        "  return sql`SELECT * FROM users WHERE id = ${id}`;",
        "}",
      ].join("\n"),
    );

    const findings = vdApp005InjectionSinks.run(makeCtx([safeDb]));
    expect(findings).toEqual([]);
  });

  it("does not flag sanitized dangerouslySetInnerHTML, static execSync, or RegExp.exec", () => {
    const safeUi = makeFile(
      "src/components/SafePreview.tsx",
      [
        "export function SafePreview({ raw }: { raw: string }) {",
        "  const clean = DOMPurify.sanitize(raw);",
        "  return (",
        "    <>",
        '      <div dangerouslySetInnerHTML={{ __html: "<p>Static</p>" }} />',
        "      <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(raw) }} />",
        "      <div dangerouslySetInnerHTML={{ __html: sanitizeHtml(raw) }} />",
        "      <div dangerouslySetInnerHTML={{ __html: clean }} />",
        "    </>",
        "  );",
        "}",
      ].join("\n"),
    );
    const safeExec = makeFile(
      "src/utils/version.ts",
      [
        'import { execSync } from "node:child_process";',
        "const re = /v(\\d+)/;",
        "export function readVersion(input: string) {",
        '  const sha = execSync("git rev-parse --short HEAD");',
        "  return { sha, match: re.exec(input) };",
        "}",
      ].join("\n"),
    );

    const findings = vdApp005InjectionSinks.run(makeCtx([safeUi, safeExec]));
    expect(findings).toEqual([]);
  });
});
