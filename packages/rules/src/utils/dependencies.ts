import type { ScannedFile } from "@vetdock/core";

export type Ecosystem = "npm" | "pypi";

export interface DeclaredDependency {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  /** Version spec as written (may be empty). */
  readonly spec: string;
  readonly file: string;
  readonly line: number;
}

/** Specs that do not resolve from the public registry, so registry checks do not apply. */
const NON_REGISTRY_SPEC_RE = /^(?:workspace:|file:|link:|portal:|git\+|git:|github:|https?:|patch:|exec:|\.{0,2}\/)/i;

function lineOf(lines: readonly string[], needle: string): number {
  const idx = lines.findIndex((l) => l.includes(needle));
  return idx === -1 ? 1 : idx + 1;
}

function fromPackageJson(file: ScannedFile): DeclaredDependency[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const out: DeclaredDependency[] = [];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const block = (parsed as Record<string, unknown>)[field];
    if (!block || typeof block !== "object") continue;
    for (const [rawName, rawSpec] of Object.entries(block as Record<string, unknown>)) {
      const spec = typeof rawSpec === "string" ? rawSpec.trim() : "";
      if (NON_REGISTRY_SPEC_RE.test(spec)) continue;
      // npm aliases: "foo": "npm:bar@^1" installs bar.
      const alias = /^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/.exec(spec);
      const name = alias ? (alias[1] ?? rawName) : rawName;
      out.push({
        ecosystem: "npm",
        name,
        spec: alias ? (alias[2] ?? "") : spec,
        file: file.path,
        line: lineOf(file.lines, `"${rawName}"`),
      });
    }
  }
  return out;
}

/** PEP 508 name at the start of a requirement string. */
const PEP508_NAME_RE = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$/;

function fromRequirementLine(raw: string, file: ScannedFile, line: number): DeclaredDependency | null {
  const text = raw.replace(/\s#.*$/, "").trim();
  if (!text || text.startsWith("#") || text.startsWith("-") || /^(?:git\+|https?:|\.{0,2}\/|file:)/i.test(text)) return null;
  if (/\s@\s*(?:git\+|https?:|file:)/i.test(text)) return null;
  const match = PEP508_NAME_RE.exec(text);
  if (!match) return null;
  return { ecosystem: "pypi", name: match[1] ?? "", spec: (match[3] ?? "").trim(), file: file.path, line };
}

function fromRequirementsTxt(file: ScannedFile): DeclaredDependency[] {
  const out: DeclaredDependency[] = [];
  file.lines.forEach((raw, i) => {
    const dep = fromRequirementLine(raw, file, i + 1);
    if (dep) out.push(dep);
  });
  return out;
}

/** `[project] dependencies = [...]` and `[tool.poetry.dependencies]` tables. */
function fromPyproject(file: ScannedFile): DeclaredDependency[] {
  const out: DeclaredDependency[] = [];
  let section = "";
  let inProjectArray = false;
  file.lines.forEach((raw, i) => {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = header[1] ?? "";
      inProjectArray = false;
      return;
    }
    if (section === "project" && /^(?:dependencies)\s*=\s*\[/.test(line)) {
      inProjectArray = !line.includes("]");
      for (const m of line.matchAll(/["']([^"']+)["']/g)) {
        const dep = fromRequirementLine(m[1] ?? "", file, i + 1);
        if (dep) out.push(dep);
      }
      return;
    }
    if (inProjectArray) {
      for (const m of line.matchAll(/["']([^"']+)["']/g)) {
        const dep = fromRequirementLine(m[1] ?? "", file, i + 1);
        if (dep) out.push(dep);
      }
      if (line.includes("]")) inProjectArray = false;
      return;
    }
    if (/^tool\.poetry\.(?:group\.[\w-]+\.)?(?:dev-)?dependencies$/.test(section)) {
      const kv = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*(.*)$/.exec(line);
      if (!kv || kv[1]?.toLowerCase() === "python") return;
      if (/\b(?:path|git|url)\s*=/.test(kv[2] ?? "")) return;
      out.push({ ecosystem: "pypi", name: kv[1] ?? "", spec: (kv[2] ?? "").replace(/["']/g, ""), file: file.path, line: i + 1 });
    }
  });
  return out;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

export function isDependencyManifest(path: string): boolean {
  const base = basename(path);
  return base === "package.json" || base === "pyproject.toml" || /^requirements(?:[-_.][\w-]+)?\.(?:txt|in)$/.test(base);
}

/** Every dependency declared in package.json / requirements*.txt / pyproject.toml (node_modules is never walked). */
export function collectDeclaredDependencies(files: readonly ScannedFile[]): DeclaredDependency[] {
  const out: DeclaredDependency[] = [];
  for (const file of files) {
    if (file.path.includes("node_modules/")) continue;
    const base = basename(file.path);
    if (base === "package.json") out.push(...fromPackageJson(file));
    else if (base === "pyproject.toml") out.push(...fromPyproject(file));
    else if (isDependencyManifest(file.path)) out.push(...fromRequirementsTxt(file));
  }
  return out;
}

/** PEP 503 normalization: case-insensitive, runs of `-_.` are equivalent. */
export function normalizePypiName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}
