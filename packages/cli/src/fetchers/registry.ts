import { CliUsageError } from "../config.js";
import { readBodyCapped } from "./download.js";

/**
 * Read-only lookups against the public npm and PyPI registries. Nothing that is
 * downloaded is installed or executed: tarballs are only unpacked as text for
 * static scanning (see extractTarGzSafely).
 */

const FETCH_TIMEOUT_MS = 30_000;
const MAX_METADATA_BYTES = 30 * 1024 * 1024;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const USER_AGENT = "vetdock-cli (+https://github.com/Harshit17x/vetdock)";

export interface RegistryPackage {
  readonly ecosystem: "npm" | "pypi";
  readonly name: string;
  readonly version: string;
  /** Source archive (.tar.gz) to scan, when the registry has one. */
  readonly tarballUrl: string | null;
  /** Registry-provided content hash (npm `dist.integrity`, PyPI sha256). */
  readonly integrity: string | null;
  /** First publish of the package, ISO-8601, when known. */
  readonly createdAt: string | null;
  /** Publish time of `version`, ISO-8601, when known. */
  readonly versionPublishedAt: string | null;
  /** npm removed the package for malware and holds the name with a placeholder. */
  readonly securityHold: boolean;
  /** The publisher's deprecation notice. Untrusted text. */
  readonly deprecated: string | null;
}

export type RegistryLookup =
  | { readonly status: "found"; readonly pkg: RegistryPackage }
  | { readonly status: "not-found" }
  | { readonly status: "error"; readonly message: string };

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) return { status: response.status, body: null };
  const text = (await readBodyCapped(response, MAX_METADATA_BYTES, "Registry response")).toString("utf8");
  return { status: response.status, body: JSON.parse(text) as unknown };
}

function npmDocUrl(name: string): string {
  return `https://registry.npmjs.org/${name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`;
}

/** Resolves `spec` (exact version, dist-tag, or empty for latest) against the npm registry. */
export async function lookupNpm(name: string, spec = ""): Promise<RegistryLookup> {
  try {
    const { status, body } = await getJson(npmDocUrl(name));
    if (status === 404) return { status: "not-found" };
    if (!body || typeof body !== "object") return { status: "error", message: `npm registry HTTP ${status}` };
    const doc = body as {
      "dist-tags"?: Record<string, string>;
      versions?: Record<string, { deprecated?: unknown; dist?: { tarball?: string; integrity?: string; shasum?: string } }>;
      time?: Record<string, string>;
    };
    const tags = doc["dist-tags"] ?? {};
    const versions = doc.versions ?? {};
    // Every version unpublished: the name is free for anyone to take over.
    if (Object.keys(versions).length === 0) return { status: "not-found" };
    const latest = tags["latest"] ?? Object.keys(versions).at(-1) ?? "";
    // Ranges (`^1.2`, `1.x`) resolve to the newest release, which is what a fresh npx launch would run.
    const isRange = /^[~^<>=*]|^\d+(?:\.(?:\d+|x|\*))?(?:\.(?:x|\*))?$|\s/i.test(spec);
    const version = !spec || isRange ? latest : Object.hasOwn(versions, spec) ? spec : (tags[spec] ?? "");
    const meta = versions[version];
    if (!meta) return { status: "error", message: `version "${spec}" of ${name} is not published (latest is ${latest})` };
    return {
      status: "found",
      pkg: {
        ecosystem: "npm",
        name,
        version,
        tarballUrl: meta?.dist?.tarball ?? null,
        integrity: meta?.dist?.integrity ?? (meta?.dist?.shasum ? `sha1-${meta.dist.shasum}` : null),
        createdAt: doc.time?.["created"] ?? null,
        versionPublishedAt: doc.time?.[version] ?? null,
        securityHold: /-security(?:\.\d+)?$/.test(latest),
        deprecated: typeof meta.deprecated === "string" && meta.deprecated ? meta.deprecated : null,
      },
    };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function lookupPypi(name: string, version = ""): Promise<RegistryLookup> {
  try {
    const base = `https://pypi.org/pypi/${encodeURIComponent(name)}`;
    // The per-version document has no release history, so the package's age always comes from the main one.
    const [main, exact] = await Promise.all([
      getJson(`${base}/json`),
      version ? getJson(`${base}/${encodeURIComponent(version)}/json`) : null,
    ]);
    if (main.status === 404) return { status: "not-found" };
    if (exact?.status === 404) return { status: "error", message: `version "${version}" of ${name} is not published` };
    const { status, body } = exact ?? main;
    if (!body || typeof body !== "object") return { status: "error", message: `PyPI HTTP ${status}` };
    const doc = body as {
      info?: { version?: string; name?: string };
      urls?: Array<{ packagetype?: string; url?: string; digests?: { sha256?: string }; upload_time_iso_8601?: string }>;
    };
    const history = (main.body as { releases?: Record<string, Array<{ upload_time_iso_8601?: string }>> } | null)?.releases;
    const sdist = (doc.urls ?? []).find((u) => u.packagetype === "sdist" && (u.url ?? "").endsWith(".tar.gz"));
    const firstUploads = Object.values(history ?? {})
      .flat()
      .map((r) => r.upload_time_iso_8601 ?? "")
      .filter(Boolean)
      .sort();
    return {
      status: "found",
      pkg: {
        ecosystem: "pypi",
        name: doc.info?.name ?? name,
        version: doc.info?.version ?? version,
        tarballUrl: sdist?.url ?? null,
        integrity: sdist?.digests?.sha256 ? `sha256-${sdist.digests.sha256}` : null,
        createdAt: firstUploads[0] ?? null,
        versionPublishedAt: (doc.urls ?? [])[0]?.upload_time_iso_8601 ?? null,
        securityHold: false,
        deprecated: null,
      },
    };
  } catch (error) {
    return { status: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

export async function downloadTarball(url: string): Promise<Buffer> {
  if (!/^https:\/\/(?:registry\.npmjs\.org|files\.pythonhosted\.org)\//.test(url)) {
    throw new CliUsageError(`Refusing to download from an unexpected host: ${url}`);
  }
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    // Neither registry redirects tarballs; following one would leave the allowlisted hosts.
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new CliUsageError(`Download failed (HTTP ${response.status}): ${url}`);
  return readBodyCapped(response, MAX_TARBALL_BYTES, "Package archive");
}

/** `npm:@scope/pkg@1.2.3`, `npm:pkg`, `pypi:pkg==1.0`, `pypi:pkg@1.0`. */
export function parsePackageTarget(target: string): { ecosystem: "npm" | "pypi"; name: string; spec: string } | null {
  const npm = /^npm:((?:@[^/@\s]+\/)?[^@\s]+)(?:@([^\s]+))?$/i.exec(target.trim());
  if (npm) return { ecosystem: "npm", name: npm[1] ?? "", spec: npm[2] ?? "" };
  const pypi = /^(?:pypi|pip):([A-Za-z0-9][A-Za-z0-9._-]*)(?:(?:==|@)([^\s]+))?$/i.exec(target.trim());
  if (pypi) return { ecosystem: "pypi", name: pypi[1] ?? "", spec: pypi[2] ?? "" };
  return null;
}
