import { describe, expect, it } from "vitest";
import { vdApp004WildcardCors } from "../../src/index.js";
import { makeCtx, makeFile } from "../helpers.js";

const file = (path: string, ...lines: string[]) => makeFile(path, lines.join("\n"));
const run = (...files: ReturnType<typeof makeFile>[]) => vdApp004WildcardCors.run(makeCtx(files));

describe("VD-APP-004 Phase 4 regressions", () => {
  describe("false positives fixed: permissive origin without credentials is a public API", () => {
    it("does not flag Origin reflection when credentials are omitted or false", () => {
      const findings = run(
        file(
          "src/server/public.ts",
          "export function publicFeed(req, res) {",
          '  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);',
          '  res.setHeader("Access-Control-Allow-Credentials", "false");',
          "}",
          "export function mw(request) {",
          "  return new Response(null, {",
          '    headers: { "Access-Control-Allow-Origin": request.headers.get("origin") ?? "*" },',
          "  });",
          "}",
          "app.use(cors({ origin: (origin, cb) => cb(null, origin) }));",
        ),
      );
      expect(findings).toEqual([]);
    });

    it("does not flag cors() with an allowlist callback, Access-Control-Allow-Origin: * alone, or test fixtures", () => {
      const findings = run(
        file(
          "src/server/cors.ts",
          'const allowlist = ["https://app.vetdock.invalid"];',
          "app.use(cors({ origin: (origin, cb) => cb(null, allowlist.includes(origin)), credentials: true }));",
          "app.use(cors({ origin(origin, callback) { if (!origin || allowlist.includes(origin)) callback(null, true); else callback(new Error('blocked')); }, credentials: true }));",
          'export const headers = { "Access-Control-Allow-Origin": "*" };',
        ),
        file(
          "src/server/__tests__/cors.test.ts",
          'app.use(cors({ origin: true, credentials: true }));',
        ),
      );
      expect(findings).toEqual([]);
    });
  });

  describe("detection gaps closed", () => {
    it("flags allow-all origin callbacks (arrow and method form) combined with credentials", () => {
      const findings = run(
        file(
          "src/server/app.ts",
          "app.use(cors({ origin: (origin, cb) => cb(null, true), credentials: true }));",
          "api.use(cors({",
          "  origin(origin, callback) { callback(null, origin); },",
          "  credentials: true,",
          "}));",
        ),
      );
      expect(findings.map((f) => f.line)).toEqual([1, 2]);
    });

    it("flags Origin reflection paired with credentials in header objects and setHeader calls", () => {
      const findings = run(
        file(
          "src/app/api/proxy/route.ts",
          "export async function GET(request: Request) {",
          "  return new Response(null, {",
          "    headers: {",
          '      "Access-Control-Allow-Origin": request.headers.get("origin") ?? "",',
          '      "Access-Control-Allow-Credentials": "true",',
          "    },",
          "  });",
          "}",
          "export function legacy(req, res) {",
          '  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);',
          '  res.setHeader("Access-Control-Allow-Credentials", true);',
          "}",
        ),
      );
      expect(findings.map((f) => f.line).sort((a, b) => a - b)).toEqual([4, 10]);
    });
  });
});
