import type { Finding, Rule } from "@vetdock/core";
import { collectDeclaredDependencies, normalizePypiName, type Ecosystem } from "../utils/dependencies.js";
import { createFinding } from "../utils/findings.js";
import { KNOWN_NEIGHBORS, POPULAR_NPM, POPULAR_PYPI } from "../utils/popular-packages.js";

/** Optimal string alignment distance (Damerau-Levenshtein with adjacent transpositions), capped early. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => {
    const row = new Array<number>(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j += 1) d[0]![j] = j;
  for (let i = 1; i < rows; i += 1) {
    let rowMin = Number.POSITIVE_INFINITY;
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
      rowMin = Math.min(rowMin, v);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length]![b.length]!;
}

const POPULAR: Readonly<Record<Ecosystem, readonly string[]>> = {
  npm: POPULAR_NPM,
  pypi: POPULAR_PYPI.map(normalizePypiName),
};
const POPULAR_SETS: Readonly<Record<Ecosystem, ReadonlySet<string>>> = {
  npm: new Set(POPULAR.npm),
  pypi: new Set(POPULAR.pypi),
};

function collapseSeparators(name: string): string {
  return name.replace(/[-_.]/g, "");
}

/** Returns the popular package `name` imitates, or null when it does not look like a typo of one. */
export function typosquatTarget(ecosystem: Ecosystem, rawName: string): string | null {
  const name = ecosystem === "pypi" ? normalizePypiName(rawName) : rawName.toLowerCase();
  if (POPULAR_SETS[ecosystem].has(name) || KNOWN_NEIGHBORS[ecosystem].has(name)) return null;
  // Short names collide with real packages too often to call anything a typo.
  const bare = name.replace(/^@[^/]+\//, "");
  if (bare.length < 5) return null;

  for (const popular of POPULAR[ecosystem]) {
    if (popular.length < 5) continue;
    if (ecosystem === "npm" && collapseSeparators(name) === collapseSeparators(popular)) return popular;
    if (editDistance(name, popular, 1) <= 1) return popular;
    // Same name under a different scope (`@supabase-js/supabase-js`) or a dropped scope is not flagged:
    // scopes are owned, so a lookalike scope is checked only by edit distance above.
  }
  return null;
}

export const vdApp006TyposquatDependency: Rule = {
  id: "VD-APP-006",
  title: "Dependency name is one typo away from a popular package (typosquat risk)",
  severity: "high",
  category: "supply-chain",
  modes: ["app"],
  fileTags: ["any"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const dep of collectDeclaredDependencies(ctx.files)) {
      const target = typosquatTarget(dep.ecosystem, dep.name);
      if (!target) continue;
      const file = ctx.files.find((f) => f.path === dep.file);
      findings.push(
        createFinding(vdApp006TyposquatDependency, {
          file: dep.file,
          line: dep.line,
          snippet: (file?.lines[dep.line - 1] ?? dep.name).trim(),
          why: `"${dep.name}" is one character away from the popular ${dep.ecosystem} package "${target}". Typosquatted and AI-hallucinated package names are registered by attackers to run code on install.`,
          remediation: `Check that "${dep.name}" is really the package you meant. If you wanted "${target}", replace it and reinstall; if not, review the package's publisher and source before keeping it.`,
          meta: { ecosystem: dep.ecosystem, package: dep.name, lookalike: target },
        }),
      );
    }
    return findings;
  },
};
