import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CliUsageError,
  extractTarGzSafely,
  parseGitHubUrl,
  resolveInspectTarget,
} from "../src/index.js";

function createTarBuffer(
  entries: Array<{ name: string; content?: string; typeFlag?: string; linkName?: string }>,
): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const body = Buffer.from(entry.content ?? "", "utf8");
    const typeFlag = entry.typeFlag ?? "0";

    header.write(entry.name.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100, "utf8");
    header.write("0000000\0", 108, "utf8");
    header.write("0000000\0", 116, "utf8");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
    header.write("00000000000\0", 136, "utf8");
    header.write("        ", 148, "utf8");
    header.write(typeFlag, 156, "utf8");
    if (entry.linkName) {
      header.write(entry.linkName.slice(0, 100), 157, "utf8");
    }
    header.write("ustar\0", 257, "utf8");
    header.write("00", 263, "utf8");

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");

    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const rem = body.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe("github fetcher and safe tar extraction", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses valid GitHub repository URLs and rejects traversal owners", () => {
    expect(parseGitHubUrl("https://github.com/vetdock/mcp-sample")).toEqual({
      owner: "vetdock",
      repo: "mcp-sample",
    });
    expect(parseGitHubUrl("https://github.com/vetdock/mcp-sample.git")).toEqual({
      owner: "vetdock",
      repo: "mcp-sample",
    });
    expect(parseGitHubUrl("https://github.com/vetdock/mcp-sample/tree/main/sub")).toEqual({
      owner: "vetdock",
      repo: "mcp-sample",
      ref: "main/sub",
    });
    expect(() => parseGitHubUrl("https://github.com/../repo")).toThrow(CliUsageError);
  });

  it("extracts valid files while skipping symlinks and stripping top-level archive folder", async () => {
    const dest = await mkdtemp(join(tmpdir(), "vetdock-tar-"));
    tempDirs.push(dest);

    const gz = gzipSync(
      createTarBuffer([
        { name: "owner-repo-sha/", typeFlag: "5" },
        { name: "owner-repo-sha/SKILL.md", content: "# Safe Skill\n" },
        { name: "owner-repo-sha/symlink.txt", content: "", typeFlag: "2", linkName: "/etc/passwd" },
      ]),
    );

    const count = await extractTarGzSafely(gz, dest, true);
    expect(count).toBe(1);
    expect(await readFile(join(dest, "SKILL.md"), "utf8")).toBe("# Safe Skill\n");
    await expect(access(join(dest, "symlink.txt"))).rejects.toThrow();
  });

  it("blocks zip-slip path traversal and absolute paths inside tarballs", async () => {
    const dest = await mkdtemp(join(tmpdir(), "vetdock-zipslip-"));
    tempDirs.push(dest);

    const traversalGz = gzipSync(
      createTarBuffer([{ name: "repo-sha/../../outside.txt", content: "bad" }]),
    );
    await expect(extractTarGzSafely(traversalGz, dest, true)).rejects.toThrow(/traversal/i);

    const absoluteGz = gzipSync(
      createTarBuffer([{ name: "/etc/passwd", content: "bad" }]),
    );
    await expect(extractTarGzSafely(absoluteGz, dest, true)).rejects.toThrow(/absolute path/i);
  });

  it("fetches GitHub tarball via fetch into temp dir and cleans it up afterwards", async () => {
    const gz = gzipSync(
      createTarBuffer([
        { name: "org-repo-123/mcp.json", content: '{"mcpServers":{}}' },
      ]),
    );
    const fetchMock = vi.fn(async () => new Response(gz, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const target = await resolveInspectTarget("https://github.com/org/repo");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readFile(join(target.rootDir, "mcp.json"), "utf8")).toBe('{"mcpServers":{}}');

    await target.cleanup();
    await expect(access(target.rootDir)).rejects.toThrow();
  });
});
