import { colors, outputWidth, scoreBar, shouldUseColor, truncate, visibleLength } from "./ui.js";
import { clean } from "./sanitize.js";

/** Terminal animation. Commands use it through `CliIo.motion`; without it, output is plain text. */
export interface Motion {
  /** Shows a spinner while `work` runs. `update` changes its text and, optionally, a real progress count. */
  during<T>(label: string, work: (update: SpinnerUpdate) => Promise<T>): Promise<T>;
  /** Prints a finished report top to bottom. A line equal to `score.final` counts up to its value first. */
  reveal(text: string, score?: ScoreAnimation): Promise<void>;
}

export type SpinnerUpdate = (label: string, done?: number, total?: number) => void;

export interface ScoreAnimation {
  /** The score line exactly as it appears in the report. */
  readonly final: string;
  /** The same line while counting, for a score between 0 and `score`. */
  readonly frame: (shown: number) => string;
  readonly score: number;
}

export interface MotionOutput {
  readonly write: (text: string) => void;
  readonly columns: () => number;
  /** Tests replace this to run without real delays. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const FRAME_MS = 80;
const SCORE_STEPS = 14;
const SCORE_STEP_MS = 30;
const LINE_MS = 14;
/** However long the report, its lines take at most this long to appear. */
const REVEAL_BUDGET_MS = 600;

const CLEAR_LINE = "\r\x1b[2K";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export interface MotionFlags {
  readonly animation?: boolean;
  readonly color?: boolean;
  readonly json?: boolean;
  readonly quiet?: boolean;
  readonly fixPrompt?: boolean;
  readonly markdown?: boolean;
  readonly sarif?: string;
}

/** The motion to use for one command: none for plain or machine-readable output. */
export function motionFor(motion: Motion | undefined, flags: MotionFlags = {}): Motion | undefined {
  if (flags.animation === false || !shouldUseColor(flags.color)) return undefined;
  if (flags.json || flags.quiet || flags.fixPrompt || flags.markdown || flags.sarif === "-") return undefined;
  return motion;
}

/** Animation is only for a person watching a terminal: never pipes, CI, or terminals that can't redraw. */
export function canAnimate(
  env: NodeJS.ProcessEnv = process.env,
  tty = Boolean(process.stdout.isTTY && process.stderr.isTTY),
): boolean {
  const set = (name: string): boolean => env[name] !== undefined && env[name] !== "" && env[name] !== "0" && env[name] !== "false";
  return tty && env["TERM"] !== "dumb" && !set("CI") && !set("VETDOCK_NO_ANIMATION");
}

export function createMotion(out: MotionOutput): Motion {
  const sleep = out.sleep ?? wait;

  /** Hides the cursor while `work` draws, and puts it back even on Ctrl-C. */
  const withCursorHidden = async <T>(work: () => Promise<T>): Promise<T> => {
    const onSignal = (signal: NodeJS.Signals): void => {
      out.write(`${CLEAR_LINE}${SHOW_CURSOR}`);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      process.kill(process.pid, signal);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    out.write(HIDE_CURSOR);
    try {
      return await work();
    } finally {
      out.write(SHOW_CURSOR);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  };

  return {
    during: (label, work) =>
      withCursorHidden(async () => {
        const c = colors(true);
        let text = label;
        let progress = "";
        const started = Date.now();
        const draw = (): void => {
          const width = Math.min(outputWidth(), out.columns() - 1);
          const elapsed = Date.now() - started;
          const frame = FRAMES[Math.floor(elapsed / FRAME_MS) % FRAMES.length] ?? "";
          const seconds = elapsed >= 2000 ? `  ${Math.floor(elapsed / 1000)}s` : "";
          const room = width - 4 - progress.length - seconds.length;
          if (room < 8) return;
          out.write(`${CLEAR_LINE}  ${c.green(frame)} ${truncate(clean(text), room)}${c.green(progress)}${c.dim(seconds)}`);
        };
        draw();
        const timer = setInterval(draw, FRAME_MS);
        try {
          return await work((next, done, total) => {
            text = next;
            progress = done !== undefined && total ? `  ${scoreBar((done / total) * 100)} ${done}/${total}` : "";
            draw();
          });
        } finally {
          clearInterval(timer);
          out.write(CLEAR_LINE);
        }
      }),

    reveal: (text, score) =>
      withCursorHidden(async () => {
        const lines = text.replace(/\n$/, "").split("\n");
        const pause = Math.min(LINE_MS, REVEAL_BUDGET_MS / lines.length);
        let owed = 0;
        for (const line of lines) {
          // A wrapped line can't be redrawn in place, so narrow terminals skip the count-up.
          if (score && line === score.final && visibleLength(line) < out.columns()) {
            for (let step = 0; step < SCORE_STEPS; step += 1) {
              const eased = 1 - (1 - step / SCORE_STEPS) ** 3;
              out.write(`${CLEAR_LINE}${score.frame(Math.round(score.score * eased))}`);
              await sleep(SCORE_STEP_MS);
            }
            out.write(CLEAR_LINE);
          }
          out.write(`${line}\n`);
          // Timers are only accurate to a few ms, so long reports pause once per several lines.
          owed += pause;
          if (owed >= 10) {
            await sleep(owed);
            owed = 0;
          }
        }
      }),
  };
}
