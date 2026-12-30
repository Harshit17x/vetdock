/**
 * Workspace discovery: finds scannable text files under `rootDir` and lists
 * git-tracked paths. Never follows symlinks, never reads outside `rootDir`,
 * and never runs anything except `git ls-files` with a static argument array.
 *
 * Ignore semantics:
 * - ALWAYS_IGNORED (node_modules, .git, build output, lockfiles) applies to every file.
 * - `.vetdockignore` and `config.ignorePaths` apply to every file.
 * - `.gitignore` applies only to untracked files, matching git: a tracked file
 *   stays tracked whatever `.gitignore` says. Env files (`.env*`) are always
 *   walked, because a gitignored `.env` is exactly what secrets rules must
 *   check against `gitTrackedFiles`.
 * - `untrusted` walks (third-party code under review) honour none of the
 *   target's own ignore files and do read `dist/` and `build/`: otherwise a
 *   malicious package could hide from the scan, or ship only built code.
 */

import { execFileSync } from "node:child_process";
import { lstat, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";
import { glob } from "tinyglobby";
import { classifyFile } from "./classifier.js";
import { createLazyAstGetter } from "./parsers/js-ast.js";
import type { ScannedFile, ScannerConfig } from "./types.js";

export const MAX_FILE_BYTES = 1_048_576;
/** Published packages often ship one large bundle, so third-party walks read bigger files. */
export const MAX_UNTRUSTED_FILE_BYTES = 5 * 1_048_576;
const BINARY_SNIFF_BYTES = 8192;
const READ_CONCURRENCY = 32;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export const ALWAYS_IGNORED: readonly string[] = Object.freeze([
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/coverage/**",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
]);

const UNTRUSTED_IGNORED: readonly string[] = Object.freeze(
  ALWAYS_IGNORED.filter((p) => p !== "**/dist/**" && p !== "**/build/**"),
);
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py)$/i;

export interface WalkOptions {
  /** The target is third-party code: ignore its own ignore files and read its build output. */
  readonly untrusted?: boolean;
}

export interface WalkResult {
  files: ScannedFile[];
  gitTrackedFiles: Set<string>;
  /** Source files too large to read. They were not scanned. */
  oversizedFiles: string[];
}

function toPosix(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isEnvPath(posixPath: string): boolean {
  return posixPath.slice(posixPath.lastIndexOf("/") + 1).startsWith(".env");
}

async function readOptionalText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/** `ignore` throws on paths it considers invalid; treat those as not ignored. */
function safeIgnores(matcher: Ignore, posixPath: string): boolean {
  try {
    return matcher.ignores(posixPath);
  } catch {
    return false;
  }
}

/**
 * Paths from `git ls-files -z`, relative to `rootDir`. Empty when git is
 * missing, `rootDir` is not inside a work tree, or git fails for any reason.
 * `core.fsmonitor=false` stops a hostile repo-local config from running a
 * command when git reads the index.
 */
export function listGitTrackedFiles(rootDir: string): Set<string> {
  try {
    const output = execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-z"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    return new Set(output.split("\0").filter((p) => p.length > 0).map(toPosix));
  } catch {
    return new Set();
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Reads one candidate file, or returns null if it is a symlink, too large, binary, or unreadable. */
async function loadFile(
  rootDir: string,
  posixPath: string,
  maxBytes: number,
  oversized: string[],
): Promise<ScannedFile | null> {
  const absolute = join(rootDir, posixPath);
  try {
    const info = await lstat(absolute);
    if (!info.isFile()) return null;
    if (info.size > maxBytes) {
      if (CODE_FILE_RE.test(posixPath)) oversized.push(posixPath);
      return null;
    }
    const buffer = await readFile(absolute);
    if (buffer.length > maxBytes) return null;
    if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
    const content = buffer.toString("utf8").replace(/^\uFEFF/, "");
    return Object.freeze({
      path: posixPath,
      content,
      lines: Object.freeze(content.split(/\r?\n/)),
      tags: classifyFile(posixPath),
      getAst: createLazyAstGetter(content, posixPath),
    });
  } catch {
    return null;
  }
}

/**
 * Discovers scannable files under `rootDir`. Results are sorted by path so
 * repeated scans of the same tree produce identical output.
 * Throws if `rootDir` is not an existing directory.
 */
export async function walkWorkspace(
  rootDir: string,
  config: ScannerConfig,
  options: WalkOptions = {},
): Promise<WalkResult> {
  const untrusted = options.untrusted === true;
  const root = resolve(rootDir);
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) throw new Error(`Scan root is not a directory: ${root}`);

  const gitTrackedFiles = listGitTrackedFiles(root);

  const vetdockIgnore = ignore()
    .add(untrusted ? "" : await readOptionalText(join(root, ".vetdockignore")))
    .add([...config.ignorePaths]);
  const gitIgnore = ignore().add(untrusted ? "" : await readOptionalText(join(root, ".gitignore")));

  const discovered = await glob("**/*", {
    cwd: root,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    ignore: [...(untrusted ? UNTRUSTED_IGNORED : ALWAYS_IGNORED)],
    expandDirectories: false,
  });

  const candidates = [...new Set(discovered.map(toPosix))]
    .filter((p) => p.length > 0 && !p.startsWith("../") && !p.startsWith("/"))
    .filter((p) => !safeIgnores(vetdockIgnore, p))
    .filter((p) => gitTrackedFiles.has(p) || isEnvPath(p) || !safeIgnores(gitIgnore, p))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const oversizedFiles: string[] = [];
  const maxBytes = untrusted ? MAX_UNTRUSTED_FILE_BYTES : MAX_FILE_BYTES;
  const loaded = await mapWithConcurrency(candidates, READ_CONCURRENCY, (p) =>
    loadFile(root, p, maxBytes, oversizedFiles),
  );
  const files = loaded.filter((file): file is ScannedFile => file !== null);
  return { files, gitTrackedFiles, oversizedFiles: oversizedFiles.sort() };
}
