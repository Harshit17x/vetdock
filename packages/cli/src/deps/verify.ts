import type { Finding, ScannedFile } from "@vetdock/core";
import { collectDeclaredDependencies, typosquatTarget, type DeclaredDependency, type Ecosystem } from "@vetdock/rules";
import { lookupNpm, lookupPypi } from "../fetchers/registry.js";
import { clean } from "../reporters/sanitize.js";
import { truncate } from "../reporters/ui.js";

/**
 * Online dependency check (opt-in with --verify-deps, or the MCP `check_package`
 * tool). Catches the two things offline analysis cannot: packages that do not
 * exist at all (AI-hallucinated names, "slopsquatting" bait) and packages that
 * only appeared in the last few weeks.
 */

export const NEW_PACKAGE_DAYS = 30;
const CONCURRENCY = 8;

export interface PackageVerdict {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly exists: boolean | null;
  readonly latestVersion: string | null;
  readonly firstPublished: string | null;
  readonly ageDays: number | null;
  readonly lookalikeOf: string | null;
  readonly verdict: "ok" | "caution" | "danger" | "unknown";
  readonly summary: string;
}

export async function checkPackage(ecosystem: Ecosystem, name: string, spec = ""): Promise<PackageVerdict> {
  const lookalikeOf = typosquatTarget(ecosystem, name);
  const lookup = ecosystem === "npm" ? await lookupNpm(name, spec) : await lookupPypi(name, spec);
  if (lookup.status === "error") {
    return {
      ecosystem, name, exists: null, latestVersion: null, firstPublished: null, ageDays: null, lookalikeOf,
      verdict: lookalikeOf ? "caution" : "unknown",
      summary: `Could not verify this package on ${ecosystem}: ${lookup.message}.${lookalikeOf ? ` The name is one typo away from "${lookalikeOf}".` : ""}`,
    };
  }
  if (lookup.status === "not-found") {
    return {
      ecosystem, name, exists: false, latestVersion: null, firstPublished: null, ageDays: null, lookalikeOf,
      verdict: "danger",
      summary: `"${name}" does not exist on ${ecosystem}. It may be a typo or a name an AI made up; an attacker can register it at any time.${lookalikeOf ? ` Did you mean "${lookalikeOf}"?` : ""}`,
    };
  }
  if (lookup.pkg.securityHold) {
    return {
      ecosystem, name, exists: true, latestVersion: lookup.pkg.version, firstPublished: lookup.pkg.createdAt, ageDays: null, lookalikeOf,
      verdict: "danger",
      summary: `npm removed "${name}" for security reasons and replaced it with an empty placeholder. Do not use it.${lookalikeOf ? ` Did you mean "${lookalikeOf}"?` : ""}`,
    };
  }
  const created = lookup.pkg.createdAt;
  const ageDays = created ? Math.floor((Date.now() - Date.parse(created)) / 86_400_000) : null;
  const young = ageDays !== null && ageDays < NEW_PACKAGE_DAYS;
  // A lookalike that has been on the registry for months is usually a real fork; one that is new is the classic squat.
  const established = ageDays !== null && ageDays >= 180;
  const verdict = lookalikeOf ? (established ? "caution" : "danger") : young ? "caution" : "ok";
  const parts = [`${name}@${lookup.pkg.version} exists on ${ecosystem}`];
  if (ageDays !== null) parts.push(`first published ${ageDays} days ago`);
  let summary = `${parts.join(", ")}.`;
  if (lookalikeOf) summary += ` Warning: the name is one typo away from "${lookalikeOf}". Make sure you meant this package.`;
  else if (young) summary += " It is very new, so check the publisher and repository before installing.";
  if (lookup.pkg.deprecated) summary += ` The publisher marked this version deprecated: "${truncate(clean(lookup.pkg.deprecated), 160)}"`;
  return {
    ecosystem, name, exists: true, latestVersion: lookup.pkg.version, firstPublished: created, ageDays, lookalikeOf, verdict, summary,
  };
}

function finding(dep: DeclaredDependency, files: readonly ScannedFile[], severity: Finding["severity"], title: string, why: string, remediation: string): Finding {
  const file = files.find((f) => f.path === dep.file);
  return {
    ruleId: "VD-APP-006",
    title,
    severity,
    category: "supply-chain",
    file: dep.file,
    line: dep.line,
    snippet: (file?.lines[dep.line - 1] ?? dep.name).trim(),
    why,
    remediation,
    meta: { ecosystem: dep.ecosystem, package: dep.name, online: true },
  };
}

export interface DependencyCheck {
  readonly findings: Finding[];
  readonly checked: number;
  /** Dependencies whose registry lookup failed. They were not verified, so callers must say so. */
  readonly unverified: string[];
}

/** Checks each declared dependency against its registry. */
export async function verifyDependencies(files: readonly ScannedFile[]): Promise<DependencyCheck> {
  const deps = collectDeclaredDependencies(files);
  const unique = new Map<string, DeclaredDependency>();
  for (const d of deps) unique.set(`${d.ecosystem}:${d.name.toLowerCase()}`, d);
  const queue = [...unique.values()];
  const findings: Finding[] = [];
  const unverified: string[] = [];

  async function worker(): Promise<void> {
    for (let dep = queue.shift(); dep; dep = queue.shift()) {
      const lookup = dep.ecosystem === "npm" ? await lookupNpm(dep.name) : await lookupPypi(dep.name);
      if (lookup.status === "error") {
        unverified.push(dep.name);
        continue;
      }
      if (lookup.status === "not-found") {
        const scoped = dep.ecosystem === "npm" && dep.name.startsWith("@");
        findings.push(
          scoped
            ? finding(
                dep, files, "low",
                "Scoped package is not on the public npm registry",
                `"${dep.name}" is not on registry.npmjs.org. That is expected for a private package; if it is meant to be public, the name is wrong.`,
                "If this comes from a private registry, nothing to do. Otherwise correct the package name.",
              )
            : finding(
                dep, files, "critical",
                "Dependency does not exist on the registry (hallucinated name)",
                `"${dep.name}" is not published on ${dep.ecosystem}. AI assistants often invent package names, and attackers register them ("slopsquatting") so the next install runs their code.`,
                "Remove it or replace it with the real package name from the library's official docs before anyone runs an install.",
              ),
        );
        continue;
      }
      if (lookup.pkg.securityHold) {
        findings.push(
          finding(
            dep, files, "critical",
            "Dependency was removed from npm for security reasons",
            `npm took down "${dep.name}" and holds the name with an empty placeholder. Versions installed earlier may have run malicious code.`,
            "Remove it, find the package you meant to use, and rotate credentials on any machine that installed it before the takedown.",
          ),
        );
        continue;
      }
      const created = lookup.pkg.createdAt;
      const age = created ? (Date.now() - Date.parse(created)) / 86_400_000 : null;
      if (age !== null && age < NEW_PACKAGE_DAYS) {
        findings.push(
          finding(
            dep, files, "high",
            "Dependency was first published only days ago",
            `"${dep.name}" first appeared on ${dep.ecosystem} ${Math.max(0, Math.floor(age))} days ago. Squatted and malicious packages are almost always brand new.`,
            "Check the publisher, download counts and linked repository. Pin an exact version once you trust it.",
          ),
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));
  return { findings, checked: unique.size - unverified.length, unverified: unverified.sort() };
}
