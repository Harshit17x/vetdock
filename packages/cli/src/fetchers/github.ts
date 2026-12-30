import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { CliUsageError } from "../config.js";
import { downloadTarball, lookupNpm, lookupPypi, parsePackageTarget } from "./registry.js";

const GITHUB_URL_RE =
  /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:tree\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*))?)?\/?$/;

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 10_000;
const FETCH_TIMEOUT_MS = 30_000;

export interface ParsedGitHubTarget {
  readonly owner: string;
  readonly repo: string;
  readonly ref?: string;
}

export interface ResolvedInspectTarget {
  readonly rootDir: string;
  readonly displayTarget: string;
  readonly cleanup: () => Promise<void>;
}

export function parseGitHubUrl(target: string): ParsedGitHubTarget | null {
  const match = GITHUB_URL_RE.exec(target.trim());
  if (!match) return null;
  const owner = match[1] ?? "";
  const repo = match[2] ?? "";
  const ref = match[3];
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new CliUsageError(`Invalid GitHub repository target: "${target}"`);
  }
  return ref ? { owner, repo, ref } : { owner, repo };
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? length : zero).toString("utf8");
}

function readTarOctal(buf: Buffer, start: number, length: number): number {
  const raw = readTarString(buf, start, length).trim();
  if (raw.length === 0) return 0;
  const parsed = Number.parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function sanitizeArchiveEntryPath(rawPath: string, stripTopDir: boolean): string | null {
  if (rawPath.includes("\0")) {
    throw new CliUsageError(`Refusing unsafe archive entry containing null byte`);
  }
  const posix = rawPath.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) {
    throw new CliUsageError(`Refusing absolute path inside archive: "${rawPath}"`);
  }

  let segments = posix.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.some((seg) => seg === "..")) {
    throw new CliUsageError(`Refusing path traversal entry inside archive: "${rawPath}"`);
  }
  if (stripTopDir && segments.length > 0) {
    segments = segments.slice(1);
  }
  if (segments.length === 0) return null;
  return segments.join("/");
}

function parsePaxPath(paxPayload: string): string | null {
  let offset = 0;
  while (offset < paxPayload.length) {
    const space = paxPayload.indexOf(" ", offset);
    if (space === -1) break;
    const len = Number.parseInt(paxPayload.slice(offset, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = paxPayload.slice(space + 1, offset + len);
    if (record.startsWith("path=")) {
      return record.slice(5).replace(/\n$/, "");
    }
    offset += len;
  }
  return null;
}

/**
 * Safely extracts a `.tar.gz` buffer into `destDir`.
 * Rejects path traversal / zip-slip, skips symlinks/hardlinks, and caps total files and bytes.
 */
export async function extractTarGzSafely(
  archiveBuffer: Buffer,
  destDir: string,
  stripTopDir = true,
): Promise<number> {
  const tar = gunzipSync(archiveBuffer, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const resolvedRoot = resolve(destDir);
  let offset = 0;
  let totalBytes = 0;
  let fileCount = 0;
  let nextPaxPath: string | null = null;
  let nextLongName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    if (header.every((byte) => byte === 0)) break;

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const size = readTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);

    const blocks = Math.ceil(size / 512);
    const dataEnd = offset + size;
    const nextHeaderOffset = offset + blocks * 512;
    if (nextHeaderOffset > tar.length) {
      throw new CliUsageError("Truncated or malformed tar archive");
    }

    const payload = tar.subarray(offset, dataEnd);
    offset = nextHeaderOffset;

    if (typeFlag === "x") {
      nextPaxPath = parsePaxPath(payload.toString("utf8"));
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      nextLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawEntryName = nextPaxPath ?? nextLongName ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    nextPaxPath = null;
    nextLongName = null;

    // Skip directories, symlinks ('2'), hardlinks ('1'), and special files. Only extract regular files ('0' or '\0').
    if (typeFlag !== "0" && typeFlag !== "\0") {
      continue;
    }

    const safeRel = sanitizeArchiveEntryPath(rawEntryName, stripTopDir);
    if (!safeRel) continue;

    fileCount += 1;
    totalBytes += size;
    if (fileCount > MAX_EXTRACTED_FILES || totalBytes > MAX_EXTRACTED_BYTES) {
      throw new CliUsageError("Archive exceeds VetDock extraction safety limits");
    }

    const outPath = resolve(resolvedRoot, safeRel);
    if (outPath !== resolvedRoot && !outPath.startsWith(resolvedRoot + sep)) {
      throw new CliUsageError(`Refusing path outside extraction root: "${rawEntryName}"`);
    }

    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, payload);
  }

  return fileCount;
}

export async function fetchGitHubArchive(parsed: ParsedGitHubTarget): Promise<Buffer> {
  const bytes = await tryFetchGitHubArchive(parsed);
  if (!bytes) {
    throw new CliUsageError(`Failed to fetch GitHub repository "${parsed.owner}/${parsed.repo}" (HTTP 404 Not Found).`);
  }
  return bytes;
}

/** Like fetchGitHubArchive, but resolves to null when the repo or ref does not exist (HTTP 404). */
async function tryFetchGitHubArchive(parsed: ParsedGitHubTarget): Promise<Buffer | null> {
  const refSegment = parsed.ref ? `/${encodeURIComponent(parsed.ref)}` : "";
  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/tarball${refSegment}`;

  const response = await fetch(url, {
    headers: {
      "User-Agent": "vetdock-cli",
      Accept: "application/vnd.github+json",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (response.status === 404) return null;
  if (response.status === 403 || response.status === 429) {
    // The REST API allows 60 unauthenticated requests an hour. The plain archive
    // download is not counted against it, so fall back to that.
    const archiveUrl = `https://github.com/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/archive/${parsed.ref ? parsed.ref.split("/").map(encodeURIComponent).join("/") : "HEAD"}.tar.gz`;
    const fallback = await fetch(archiveUrl, {
      headers: { "User-Agent": "vetdock-cli" },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (fallback.status === 404) return null;
    if (fallback.ok) return readCapped(fallback);
  }
  if (!response.ok) {
    throw new CliUsageError(
      `Failed to fetch GitHub repository "${parsed.owner}/${parsed.repo}" (HTTP ${response.status} ${response.statusText}).`,
    );
  }

  return readCapped(response);
}

async function readCapped(response: Response): Promise<Buffer> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new CliUsageError(`GitHub archive exceeds maximum allowed size (${MAX_DOWNLOAD_BYTES} bytes).`);
    }
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw new CliUsageError(`GitHub archive exceeds maximum allowed size (${MAX_DOWNLOAD_BYTES} bytes).`);
  }
  return bytes;
}

export async function resolveInspectTarget(target: string): Promise<ResolvedInspectTarget> {
  if (/^https?:\/\//i.test(target) && !parseGitHubUrl(target)) {
    throw new CliUsageError(
      `Unsupported URL "${target}". Currently only GitHub repository URLs (https://github.com/owner/repo) and local directories are supported.`,
    );
  }

  const pkg = parsePackageTarget(target);
  if (pkg) {
    const lookup = pkg.ecosystem === "npm" ? await lookupNpm(pkg.name, pkg.spec) : await lookupPypi(pkg.name, pkg.spec);
    if (lookup.status === "not-found") {
      throw new CliUsageError(`${pkg.ecosystem} package "${pkg.name}" does not exist on the public registry.`);
    }
    if (lookup.status === "error") throw new CliUsageError(`Could not look up ${pkg.name}: ${lookup.message}`);
    if (!lookup.pkg.tarballUrl) {
      throw new CliUsageError(`${pkg.name}@${lookup.pkg.version} has no source archive (.tar.gz) to inspect.`);
    }
    const tempDir = await mkdtemp(join(tmpdir(), "vetdock-inspect-"));
    try {
      await extractTarGzSafely(await downloadTarball(lookup.pkg.tarballUrl), tempDir, true);
      return {
        rootDir: tempDir,
        displayTarget: `${pkg.ecosystem}:${lookup.pkg.name}@${lookup.pkg.version}`,
        cleanup: async () => {
          await rm(tempDir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  const github = parseGitHubUrl(target);
  if (github) {
    const tempDir = await mkdtemp(join(tmpdir(), "vetdock-inspect-"));
    try {
      // `/tree/main/src/filesystem` is a branch followed by a folder, but branch names can contain
      // slashes too: try the longest ref first and treat whatever is left as a subdirectory.
      const segments = github.ref ? github.ref.split("/") : [];
      let archive: Buffer | null = null;
      let subPath = "";
      if (segments.length === 0) {
        archive = await fetchGitHubArchive(github);
      } else {
        for (let take = segments.length; take >= 1 && !archive; take -= 1) {
          archive = await tryFetchGitHubArchive({ ...github, ref: segments.slice(0, take).join("/") });
          if (archive) subPath = segments.slice(take).join("/");
        }
        if (!archive) {
          throw new CliUsageError(
            `Failed to fetch GitHub repository "${github.owner}/${github.repo}" at "${github.ref}" (HTTP 404 Not Found).`,
          );
        }
      }
      await extractTarGzSafely(archive, tempDir, true);
      let rootDir = tempDir;
      if (subPath) {
        const candidate = resolve(tempDir, subPath);
        if (!candidate.startsWith(resolve(tempDir) + sep)) throw new CliUsageError(`Invalid path in URL: "${subPath}"`);
        const info = await stat(candidate).catch(() => null);
        if (!info?.isDirectory()) throw new CliUsageError(`Folder "${subPath}" not found in ${github.owner}/${github.repo}.`);
        rootDir = candidate;
      }
      return {
        rootDir,
        displayTarget: target,
        cleanup: async () => {
          await rm(tempDir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await rm(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  const localPath = resolve(target);
  try {
    const info = await stat(localPath);
    if (!info.isDirectory()) {
      throw new CliUsageError(`Inspect target is not a directory: "${target}"`);
    }
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(`Inspect target not found: "${target}"`);
  }

  return {
    rootDir: localPath,
    displayTarget: target,
    cleanup: async () => undefined,
  };
}
