import { describe, expect, it } from "vitest";
import { vdApp004WildcardCors } from "../src/index.js";
import { makeCtx, makeFile } from "./helpers.js";

describe("VD-APP-004 wildcard-cors", () => {
  it("flags Access-Control-Allow-Origin: * combined with Access-Control-Allow-Credentials: true in next.config and vercel.json", () => {
    const nextConfig = makeFile(
      "next.config.mjs",
      [
        "export default {",
        "  async headers() {",
        "    return [{",
        '      source: "/api/:path*",',
        "      headers: [",
        '        { key: "Access-Control-Allow-Origin", value: "*" },',
        '        { key: "Access-Control-Allow-Credentials", value: "true" },',
        "      ],",
        "    }];",
        "  },",
        "};",
      ].join("\n"),
    );
    const vercelConfig = makeFile(
      "vercel.json",
      JSON.stringify({
        headers: [
          {
            source: "/api/(.*)",
            headers: [
              { key: "Access-Control-Allow-Origin", value: "*" },
              { key: "Access-Control-Allow-Credentials", value: "true" },
            ],
          },
        ],
      }),
    );

    const findings = vdApp004WildcardCors.run(makeCtx([nextConfig, vercelConfig]));
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.ruleId === "VD-APP-004" && f.severity === "high")).toBe(true);
  });

  it("flags cors({ origin: true, credentials: true }) and unchecked req.headers.origin reflection", () => {
    const expressCors = makeFile(
      "src/server.ts",
      [
        "app.use(cors({ origin: true, credentials: true }));",
        "export function handler(req, res) {",
        '  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);',
        '  res.setHeader("Access-Control-Allow-Credentials", "true");',
        "}",
      ].join("\n"),
    );

    const findings = vdApp004WildcardCors.run(makeCtx([expressCors]));
    expect(findings).toHaveLength(2);
  });

  it("does not flag public read-only Access-Control-Allow-Origin: * without credentials", () => {
    const publicCors = makeFile(
      "next.config.mjs",
      [
        "export default {",
        "  async headers() {",
        "    return [{",
        '      source: "/public/:path*",',
        "      headers: [",
        '        { key: "Access-Control-Allow-Origin", value: "*" },',
        "      ],",
        "    }];",
        "  },",
        "};",
      ].join("\n"),
    );
    const publicExpress = makeFile("src/public-api.ts", 'app.use(cors({ origin: "*" }));');

    const findings = vdApp004WildcardCors.run(makeCtx([publicCors, publicExpress]));
    expect(findings).toEqual([]);
  });

  it("does not flag explicit origin allowlist checks or allowlisted origin reflection", () => {
    const safeReflect = makeFile(
      "src/cors.ts",
      [
        'const ALLOWED = ["https://app.example.com"];',
        "export function applyCors(req, res) {",
        "  const origin = req.headers.origin;",
        "  if (origin && ALLOWED.includes(origin)) {",
        '    res.setHeader("Access-Control-Allow-Origin", origin);',
        '    res.setHeader("Access-Control-Allow-Credentials", "true");',
        "  }",
        "}",
        'app.use(cors({ origin: ["https://app.example.com"], credentials: true }));',
      ].join("\n"),
    );

    const findings = vdApp004WildcardCors.run(makeCtx([safeReflect]));
    expect(findings).toEqual([]);
  });
});
