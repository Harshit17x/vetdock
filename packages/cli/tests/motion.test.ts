import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";
import { canAnimate, createMotion, motionFor } from "../src/reporters/motion.js";

const CANARY_DIR = fileURLToPath(new URL("../../../examples/vulnerable-vibe-app", import.meta.url));

function capture(columns = 120) {
  const written: string[] = [];
  const stdout: string[] = [];
  let slept = 0;
  const motion = createMotion({
    write: (text) => void written.push(text),
    columns: () => columns,
    sleep: async (ms) => void (slept += ms),
  });
  return { written, stdout, motion, slept: () => slept, io: { stdout: (t: string) => void stdout.push(t), stderr: () => {}, motion } };
}

/** What is left on screen once every in-place redraw has been applied. */
function screen(written: readonly string[]): string {
  return written
    .join("")
    .replace(/\x1b\[\?25[lh]/g, "")
    .split("\n")
    .map((line) => line.split("\r\x1b[2K").at(-1) ?? "")
    .join("\n");
}

const stripTiming = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/in \d+ ms/g, "in N ms").trimEnd();

describe("terminal animation", () => {
  it("leaves the same report on screen as plain output", async () => {
    const animated = capture();
    const plain = capture();
    expect(await runCli(["node", "vetdock", "scan", CANARY_DIR, "--color"], animated.io)).toBe(1);
    expect(await runCli(["node", "vetdock", "scan", CANARY_DIR, "--no-animation"], plain.io)).toBe(1);
    expect(animated.stdout).toEqual([]);
    expect(plain.written).toEqual([]);
    expect(stripTiming(screen(animated.written))).toBe(stripTiming(plain.stdout.join("\n")));
    expect(animated.written.join("")).toMatch(/Checking for injection/);
  });

  it.each(["--json", "--quiet", "--fix-prompt", "--markdown", "--sarif=-", "--no-color", "--no-animation"])(
    "writes no animation with %s",
    async (flag) => {
      const cap = capture();
      await runCli(["node", "vetdock", "scan", CANARY_DIR, ...(flag === "--no-color" ? [] : ["--color"]), flag], cap.io);
      expect(cap.written).toEqual([]);
      expect(cap.stdout).toHaveLength(1);
    },
  );

  it("puts no color codes in piped output unless asked", () => {
    const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["FORCE_COLOR", "CI", "NO_COLOR"].includes(k)));
    const run = (...flags: string[]) => spawnSync(process.execPath, [cli, "scan", CANARY_DIR, ...flags], { env, encoding: "utf8" }).stdout;
    expect(run()).toContain("SHIP GATE: BLOCKED");
    expect(run()).not.toContain("\x1b");
    expect(run("--color")).toContain("\x1b[");
  });

  it("keeps long reports quick", async () => {
    const cap = capture();
    await cap.motion.reveal(Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n"));
    expect(cap.slept()).toBeLessThanOrEqual(620);
  });

  it("counts the score up, and skips that when the line would wrap", async () => {
    const score = { final: "score 80/100", score: 80, frame: (n: number) => `score ${n}/100` };
    const wide = capture();
    await wide.motion.reveal(`top\n${score.final}\nend`, score);
    expect(wide.written.join("")).toContain("score 0/100");
    expect(screen(wide.written)).toBe("top\nscore 80/100\nend\n");
    const narrow = capture(10);
    await narrow.motion.reveal(score.final, score);
    expect(narrow.written.join("")).not.toContain("score 0/100");
  });

  it("clears the spinner and restores the cursor when the work fails", async () => {
    const cap = capture();
    const listeners = process.listenerCount("SIGINT");
    await expect(cap.motion.during("Working", async () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    expect(cap.written.at(-1)).toBe("\x1b[?25h");
    expect(screen(cap.written)).toBe("");
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("strips control characters from spinner text", async () => {
    const cap = capture();
    await cap.motion.during("npm:evil\x1b]0;owned\x07\x1b[2J", async () => {});
    expect(cap.written.join("")).not.toMatch(/\x1b\]0|\x1b\[2J|\x07/);
  });

  it("only animates for a person at a capable terminal", () => {
    expect(canAnimate({ TERM: "xterm-256color" }, true)).toBe(true);
    expect(canAnimate({ TERM: "xterm-256color" }, false)).toBe(false);
    expect(canAnimate({ TERM: "dumb" }, true)).toBe(false);
    expect(canAnimate({ CI: "true" }, true)).toBe(false);
    expect(canAnimate({ VETDOCK_NO_ANIMATION: "1" }, true)).toBe(false);
    const { motion } = capture();
    expect(motionFor(motion, { color: true })).toBe(motion);
    expect(motionFor(motion, { color: true, animation: false })).toBeUndefined();
  });
});
