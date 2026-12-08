import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildStickyCommentBody,
  STICKY_COMMENT_MARKER,
  upsertPullRequestComment,
} from "../src/github-comment.js";
import { extractPrNumber, parseActionInputs, runAction } from "../src/run.js";

const CANARY_DIR = fileURLToPath(new URL("../../examples/vulnerable-vibe-app", import.meta.url));

describe("VetDock GitHub Action", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses default and explicit action inputs and rejects invalid mode or fail-on", () => {
    expect(parseActionInputs({})).toEqual({
      path: ".",
      mode: "all",
      failOn: "high",
      commentOnPr: true,
      githubToken: "",
    });

    expect(
      parseActionInputs({
        INPUT_PATH: "./apps/web",
        INPUT_MODE: "mcp",
        "INPUT_FAIL-ON": "critical",
        "INPUT_COMMENT-ON-PR": "false",
        "INPUT_GITHUB-TOKEN": "ghp_synthetic_token",
      }),
    ).toEqual({
      path: "./apps/web",
      mode: "mcp",
      failOn: "critical",
      commentOnPr: false,
      githubToken: "ghp_synthetic_token",
    });

    expect(() => parseActionInputs({ INPUT_MODE: "invalid" })).toThrow(/mode/i);
    expect(() => parseActionInputs({ "INPUT_FAIL-ON": "invalid" })).toThrow(/fail-on/i);
  });

  it("creates a new sticky PR comment when none exists and updates existing sticky comment via PATCH", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
        if (method === "GET") {
          return new Response(JSON.stringify([{ id: 10, body: "unrelated comment" }]), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 11 }), { status: 201 });
      }),
    );

    const created = await upsertPullRequestComment({
      apiUrl: "https://api.github.com",
      repository: "vetdock/vetdock",
      prNumber: 42,
      token: "synthetic-token",
      markdownBody: "## VetDock Security Report",
    });
    expect(created).toBe("created");
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.body).toContain(STICKY_COMMENT_MARKER);

    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
        if (method === "GET") {
          return new Response(
            JSON.stringify([{ id: 99, body: buildStickyCommentBody("old report") }]),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ id: 99 }), { status: 200 });
      }),
    );

    const updated = await upsertPullRequestComment({
      apiUrl: "https://api.github.com",
      repository: "vetdock/vetdock",
      prNumber: 42,
      token: "synthetic-token",
      markdownBody: "## Updated Report",
    });
    expect(updated).toBe("updated");
    expect(calls[1]?.method).toBe("PATCH");
    expect(calls[1]?.url).toContain("/issues/comments/99");
  });

  it("extracts PR number from GITHUB_EVENT_PATH and runs full action outputting grade/score/passed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vetdock-action-"));
    tempDirs.push(dir);
    const eventPath = join(dir, "event.json");
    const outputPath = join(dir, "github_output.txt");
    await writeFile(eventPath, JSON.stringify({ pull_request: { number: 7 } }), "utf8");
    await writeFile(outputPath, "", "utf8");

    expect(await extractPrNumber({ GITHUB_EVENT_PATH: eventPath })).toBe(7);

    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
        if ((init?.method ?? "GET") === "GET") {
          return new Response("[]", { status: 200 });
        }
        return new Response("{}", { status: 201 });
      }),
    );

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await runAction({
      INPUT_PATH: CANARY_DIR,
      INPUT_MODE: "all",
      "INPUT_FAIL-ON": "high",
      "INPUT_COMMENT-ON-PR": "true",
      "INPUT_GITHUB-TOKEN": "synthetic-token",
      GITHUB_REPOSITORY: "vetdock/vetdock",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputPath,
    });
    stdoutSpy.mockRestore();

    expect(code).toBe(1);
    const outputs = await readFile(outputPath, "utf8");
    expect(outputs).toContain("grade=F");
    expect(outputs).toContain("score=0");
    expect(outputs).toContain("passed=false");
    expect(fetchCalls).toEqual([
      "GET https://api.github.com/repos/vetdock/vetdock/issues/7/comments?per_page=100&page=1",
      "POST https://api.github.com/repos/vetdock/vetdock/issues/7/comments",
    ]);
  });
});
