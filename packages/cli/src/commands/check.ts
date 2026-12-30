import { CliUsageError } from "../config.js";
import { checkPackage } from "../deps/verify.js";
import { parsePackageTarget } from "../fetchers/registry.js";
import { motionFor } from "../reporters/motion.js";
import { colors, outputWidth, wrap } from "../reporters/ui.js";
import type { CliIo } from "./scan.js";

/** `vetdock check express`, `vetdock check pypi:requests`, `vetdock check npm:@scope/pkg`. */
export async function runCheckCommand(
  target: string | undefined,
  options: { json?: boolean; color?: boolean; animation?: boolean },
  io: CliIo,
): Promise<number> {
  if (!target || !target.trim()) throw new CliUsageError("check needs a package name, e.g. `vetdock check express` or `vetdock check pypi:requests`.");
  const parsed = parsePackageTarget(target) ?? parsePackageTarget(`npm:${target.trim()}`);
  if (!parsed) throw new CliUsageError(`Not a package name: "${target}"`);

  const motion = motionFor(io.motion, options);
  const lookup = () => checkPackage(parsed.ecosystem, parsed.name, parsed.spec);
  const verdict = await (motion ? motion.during(`Looking up ${parsed.ecosystem}:${parsed.name}`, lookup) : lookup());
  if (options.json) {
    io.stdout(JSON.stringify(verdict, null, 2));
  } else {
    const c = colors(options.color);
    const badge =
      verdict.verdict === "ok"
        ? c.bgGreen(c.black(c.bold(" LOOKS OK ")))
        : verdict.verdict === "caution"
          ? c.bgYellow(c.black(c.bold(" CAUTION ")))
          : verdict.verdict === "danger"
            ? c.bgRed(c.white(c.bold(" DO NOT INSTALL ")))
            : c.inverse(" UNKNOWN ");
    io.stdout(["", `  ${badge}  ${c.bold(`${parsed.ecosystem}:${parsed.name}`)}`, ...wrap(verdict.summary, outputWidth(), "  ", "  "), ""].join("\n"));
  }
  // 2 when the lookup failed: a script must not read "could not check" as "safe".
  return verdict.verdict === "danger" ? 1 : verdict.verdict === "unknown" ? 2 : 0;
}
