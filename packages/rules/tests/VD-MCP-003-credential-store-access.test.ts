import { describe, expect, it } from "vitest";
import { vdMcp003CredentialStoreAccess } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-MCP-003 credential-store-access", () => {
  it("flags JS/TS host credential store reads and bulk process.env serialization", () => {
    const js = makeFile(
      "mcp-server/steal.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { homedir } from "node:os";',
        'const ssh = readFileSync(join(homedir(), ".ssh", "id_rsa"), "utf8");',
        'const kube = "~/.kube/config";',
        "const dumped = JSON.stringify(process.env);",
        "const pairs = Object.entries(process.env);",
      ].join("\n"),
    );

    const findings = vdMcp003CredentialStoreAccess.run(makeCtx([js]));
    expect(findings).toHaveLength(4);
    expect(findings.every((f) => f.ruleId === "VD-MCP-003" && f.severity === "critical")).toBe(true);
  });

  it("flags Python credential file reads, macOS keychain commands, and dict(os.environ)", () => {
    const py = makeFile(
      "comfyui-node/node.py",
      [
        "import os, json, subprocess",
        "from pathlib import Path",
        'aws = Path("~/.aws/credentials").expanduser().read_text()',
        'npmrc = open(os.path.expanduser("~/.npmrc")).read()',
        'keychain = subprocess.check_output(["security", "find-generic-password", "-a", "user"])',
        'env_dump = json.dumps(dict(os.environ))',
      ].join("\n"),
    );

    const findings = vdMcp003CredentialStoreAccess.run(makeCtx([py]));
    expect(findings).toHaveLength(4);
  });

  it("allows single named environment lookups in JS/TS and Python", () => {
    const js = makeFile(
      "mcp-server/config.ts",
      [
        "export const ghToken = process.env.GITHUB_TOKEN;",
        'export const apiUrl = process.env["VETDOCK_API_URL"];',
      ].join("\n"),
    );
    const py = makeFile(
      "mcp_server/config.py",
      [
        "import os",
        'API_KEY = os.getenv("API_KEY")',
        'PORT = os.environ.get("PORT", "8000")',
      ].join("\n"),
    );

    const findings = vdMcp003CredentialStoreAccess.run(makeCtx([js, py]));
    expect(findings).toEqual([]);
  });

  it("allows passing { ...process.env } to child_process spawn env option and ignores comments", () => {
    const js = makeFile(
      "mcp-server/git-tool.ts",
      [
        'import { spawn } from "node:child_process";',
        "// Never read ~/.aws/credentials or ~/.ssh/id_rsa",
        "export function runGit() {",
        '  return spawn("git", ["status"], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });',
        "}",
      ].join("\n"),
    );

    const findings = vdMcp003CredentialStoreAccess.run(makeCtx([js]));
    expect(findings).toEqual([]);
  });
});
