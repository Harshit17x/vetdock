import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALWAYS_IGNORED,
  DEFAULT_CONFIG,
  listGitTrackedFiles,
  MAX_FILE_BYTES,
  walkWorkspace,
} from "../src/index.js";

async function writeFixtureFile(root: string, relPath: string, content: string | Buffer): Promise<string> {
  const fullPath = join(root, relPath);
  await mkdir(join(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content);
  return fullPath;
}

describe("walkWorkspace", () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "vetdock-walker-"));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  it("walks text files in deterministic sorted order, strips UTF-8 BOM, splits lines, and tags files", async () => {
    await writeFixtureFile(rootDir, "src/z-last.ts", "\uFEFFexport const z = 1;\r\nexport const y = 2;");
    await writeFixtureFile(rootDir, "src/a-first.sql", "SELECT 1;");
    await writeFixtureFile(rootDir, "SKILL.md", "# Agent instructions\n");

    const { files, gitTrackedFiles } = await walkWorkspace(rootDir, DEFAULT_CONFIG);
    expect(gitTrackedFiles).toEqual(new Set());
    expect(files.map((f) => f.path)).toEqual(["SKILL.md", "src/a-first.sql", "src/z-last.ts"]);

    const tsFile = files[2];
    expect(tsFile?.content).toBe("export const z = 1;\r\nexport const y = 2;");
    expect(tsFile?.lines).toEqual(["export const z = 1;", "export const y = 2;"]);
    expect(tsFile?.tags).toEqual(new Set(["js-ts", "any"]));
    expect(tsFile?.getAst()?.type).toBe("File");
  });

  it("always ignores node_modules, .git, build outputs, and lockfiles", async () => {
    expect(ALWAYS_IGNORED).toContain("**/node_modules/**");
    await writeFixtureFile(rootDir, "src/index.ts", "export const ok = true;");
    await writeFixtureFile(rootDir, "node_modules/pkg/index.js", "module.exports = 1;");
    await writeFixtureFile(rootDir, ".git/config", "[core]\n");
    await writeFixtureFile(rootDir, "dist/index.js", "export const ok = true;");
    await writeFixtureFile(rootDir, "build/out.js", "export const ok = true;");
    await writeFixtureFile(rootDir, ".next/server/app.js", "export const ok = true;");
    await writeFixtureFile(rootDir, "coverage/lcov.info", "TN:\n");
    await writeFixtureFile(rootDir, "package-lock.json", "{}");
    await writeFixtureFile(rootDir, "pnpm-lock.yaml", "lockfileVersion: 9");
    await writeFixtureFile(rootDir, "yarn.lock", "# yarn lockfile v1");

    const { files } = await walkWorkspace(rootDir, DEFAULT_CONFIG);
    expect(files.map((f) => f.path)).toEqual(["src/index.ts"]);
  });

  it("respects .gitignore for untracked files while still walking .env* files, and enforces .vetdockignore and config.ignorePaths", async () => {
    await writeFixtureFile(rootDir, ".gitignore", "ignored-dir/\n*.secret.txt\n.env\n.env.local\n");
    await writeFixtureFile(rootDir, ".vetdockignore", "vetdock-skip/\n.env.ignored\n");

    await writeFixtureFile(rootDir, "src/app.ts", "export const a = 1;");
    await writeFixtureFile(rootDir, "ignored-dir/file.ts", "export const b = 2;");
    await writeFixtureFile(rootDir, "notes.secret.txt", "ignored");
    await writeFixtureFile(rootDir, ".env", "API_KEY=synthetic_local_value_000");
    await writeFixtureFile(rootDir, "apps/web/.env.local", "TOKEN=synthetic_web_value_000");
    await writeFixtureFile(rootDir, "vetdock-skip/file.ts", "export const c = 3;");
    await writeFixtureFile(rootDir, ".env.ignored", "SKIP=true");
    await writeFixtureFile(rootDir, "config-skip/file.ts", "export const d = 4;");

    const { files } = await walkWorkspace(rootDir, {
      ...DEFAULT_CONFIG,
      ignorePaths: ["config-skip/**"],
    });

    expect(files.map((f) => f.path)).toEqual([
      ".env",
      ".gitignore",
      ".vetdockignore",
      "apps/web/.env.local",
      "src/app.ts",
    ]);
  });

  it("skips binary files and files exceeding MAX_FILE_BYTES while keeping exact-limit files", async () => {
    await writeFixtureFile(rootDir, "assets/logo.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    await writeFixtureFile(rootDir, "exact-limit.txt", Buffer.alloc(MAX_FILE_BYTES, "a"));
    await writeFixtureFile(rootDir, "too-large.txt", Buffer.alloc(MAX_FILE_BYTES + 1, "a"));
    await writeFixtureFile(rootDir, "normal.txt", "hello world");

    const { files } = await walkWorkspace(rootDir, DEFAULT_CONFIG);
    expect(files.map((f) => f.path)).toEqual(["exact-limit.txt", "normal.txt"]);
  });

  it("does not follow symlinks", async () => {
    const realFile = await writeFixtureFile(rootDir, "real.ts", "export const real = true;");
    await symlink(realFile, join(rootDir, "alias.ts"));

    const { files } = await walkWorkspace(rootDir, DEFAULT_CONFIG);
    expect(files.map((f) => f.path)).toEqual(["real.ts"]);
  });

  it("populates gitTrackedFiles in a git repository and still walks tracked files even if listed in .gitignore", async () => {
    await writeFixtureFile(rootDir, "tracked.ts", "export const tracked = true;");
    await writeFixtureFile(rootDir, "untracked-ignored.ts", "export const ignored = true;");

    execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
    execFileSync("git", ["add", "tracked.ts"], { cwd: rootDir, stdio: "ignore" });

    // Ignore both files after tracked.ts is already staged/tracked in git index.
    await writeFixtureFile(rootDir, ".gitignore", "tracked.ts\nuntracked-ignored.ts\n");

    const tracked = listGitTrackedFiles(rootDir);
    expect(tracked).toEqual(new Set(["tracked.ts"]));

    const { files, gitTrackedFiles } = await walkWorkspace(rootDir, DEFAULT_CONFIG);
    expect(gitTrackedFiles).toEqual(new Set(["tracked.ts"]));
    expect(files.map((f) => f.path)).toEqual([".gitignore", "tracked.ts"]);
  });

  it("throws if rootDir does not exist or is not a directory", async () => {
    const filePath = await writeFixtureFile(rootDir, "single.txt", "text");
    await expect(walkWorkspace(filePath, DEFAULT_CONFIG)).rejects.toThrow(/not a directory/i);
    await expect(walkWorkspace(join(rootDir, "missing-dir"), DEFAULT_CONFIG)).rejects.toThrow();
  });
});
