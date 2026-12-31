import { createHash } from "node:crypto";
import type { CommandResult } from "../platform/command.ts";
import { MingleError } from "./errors.ts";
import { parseDuration } from "./schedule.ts";

/**
 * Reminders that fire on change (docs/spec.md 4.6): Mingle runs a shell command on the reminder's
 * rule and wakes the agent only when its output changes. Pure, apart from hashing.
 */

export const CHECK_TIMEOUT_MS = 60_000;
export const CHECK_MAX_OUTPUT = 1024 * 1024;
/** How much of the current output is told to the agent at set-up and on a change; never stored. */
export const CHECK_OUTPUT_KEPT = 4000;
/** Failed runs in a row before the agent hears about it, once. */
export const CHECK_FAILURES_TOLD = 3;
export const CHECK_MIN_INTERVAL_MS = 60_000;
/** How long a check runs when `--for` is not given, and the longest finite `--for` (use `--for forever` for no deadline). */
export const CHECK_DEFAULT_FOR_MS = 7 * 86_400_000;
export const CHECK_MAX_FOR_MS = 90 * 86_400_000;
const SHOWN = 1500;
const MAX_COMMAND = 4000;
const FOR_HINT = "use a duration up to 90d, or forever: --for 3d, --for 30d, --for forever";

export type CheckOutcome =
  | {
      readonly ok: true;
      readonly hash: string;
      readonly output: string;
      /** Whether the whole output matches the reminder's `--match`; undefined without one. */
      readonly matched?: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** The longest `--match` pattern. */
export const MATCH_MAX = 500;

/**
 * A `--match` pattern: a JavaScript regular expression, without slashes or flags, at most 500
 * characters. A pattern that does not compile fails with `match_invalid`.
 */
export function checkMatch(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text)
    throw new MingleError("match_required", "give --match a regular expression, like --match 'SUCCESS|FAILURE'");
  if (text.length > MATCH_MAX)
    throw new MingleError("match_too_long", `keep the pattern under ${MATCH_MAX} characters`);
  try {
    new RegExp(text);
  } catch (error) {
    throw new MingleError(
      "match_invalid",
      `--match is not a valid regular expression (${(error as Error).message.replace(/^Invalid regular expression: /, "")}); write it without slashes, like --match 'state: (merged|closed)'`,
    );
  }
  return text;
}

/** Whether the output matches a pattern that `checkMatch` accepted. */
export function matches(pattern: string, output: string): boolean {
  try {
    return new RegExp(pattern).test(output);
  } catch {
    return false;
  }
}

export function checkCommand(command: unknown): string {
  const text = typeof command === "string" ? command.trim() : "";
  if (!text) throw new MingleError("check_required", "give --check a shell command, like --check 'gh pr checks 12'");
  if (text.length > MAX_COMMAND)
    throw new MingleError("check_too_long", "keep the command under 4000 characters; put a longer one in a script");
  return text;
}

/**
 * When a check stops running: `now + 7d` by default, `null` for `--for forever`, or `now + duration`
 * up to 90 days. Any other value fails with `check_for_invalid`.
 */
export function checkUntil(value: unknown, now: number): number | null {
  if (value === undefined) return now + CHECK_DEFAULT_FOR_MS;
  if (typeof value !== "string") throw new MingleError("check_for_invalid", FOR_HINT);
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "forever") return null;
  let runFor: number;
  try {
    runFor = parseDuration(trimmed);
  } catch {
    throw new MingleError("check_for_invalid", FOR_HINT);
  }
  if (runFor > CHECK_MAX_FOR_MS || runFor <= 0) throw new MingleError("check_for_invalid", FOR_HINT);
  return now + runFor;
}

/** How many of standard error's last lines a failed run's reason carries, and how long it may get. */
export const STDERR_LINES = 5;
export const STDERR_MAX = 400;
const MASK = "••••";

/** Shapes of credentials worth masking wherever they turn up in a tool's complaint. */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  // user:password@ in any URL, a proxy's above all.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${MASK}@`],
  // Authorization: Bearer <token>, Basic <base64>, token <token>.
  [/\b(bearer|basic|token)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1$2${MASK}`],
  // name=value / name: value where the name says what it is.
  [
    /\b([\w.-]*(?:token|secret|passwd|password|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth|authorization|credential|cookie|session|key))(["']?\s*[:=]\s*["']?)(?!(?:bearer|basic|token)\s|••••)([^\s"'&,;]+)/gi,
    `$1$2${MASK}`,
  ],
  // Well-known token formats that need no name next to them.
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    MASK,
  ],
];

/**
 * Masks what could be a credential: each known secret value (the configured proxy's URL and
 * password), then the usual shapes — URL user info, `Bearer …`, `token=…`, `password: …`, known
 * token formats.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  // Longest first, so a password inside a URL does not leave the rest of the URL behind.
  for (const secret of [...new Set(secrets)].filter((v) => v.length >= 4).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(MASK);
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * The last few lines a failed command printed to standard error, on one line, redacted, at most
 * `STDERR_MAX` characters (the end kept: that is where tools say what went wrong). Empty when there
 * is nothing to show.
 */
export function stderrTail(stderr: string | undefined, secrets: readonly string[] = []): string {
  if (!stderr) return "";
  const lines = stderr
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour codes are stripped on purpose
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-STDERR_LINES);
  // Redacted before cutting, so a secret is never left half-shown at the cut.
  const text = redact(lines.join(" | "), secrets);
  return text.length > STDERR_MAX ? `…${text.slice(text.length - STDERR_MAX + 1)}` : text;
}

/**
 * What a run says: the output to compare, or why it failed. Failures are known strings — a timeout,
 * too much output, a cancellation, a spawn failure or the exit code — never an exception's message.
 * A non-zero exit adds the end of the command's standard error, redacted (`secrets` are the values
 * Mingle knows to be sensitive, like its proxy's password); a run that exits 0 keeps none of it.
 */
export function outcome(result: CommandResult, match?: string | null, secrets: readonly string[] = []): CheckOutcome {
  if (result.killed === "timeout") return { ok: false, error: `timed out after ${CHECK_TIMEOUT_MS / 1000}s` };
  if (result.killed === "output_too_large") return { ok: false, error: "printed more than 1 MiB" };
  if (result.killed === "cancelled") return { ok: false, error: "was cancelled" };
  if (result.killed) return { ok: false, error: "could not run" };
  if (result.code !== 0) {
    const tail = stderrTail(result.stderr, secrets);
    return { ok: false, error: tail ? `exited with ${result.code}: ${tail}` : `exited with ${result.code}` };
  }
  const output = result.stdout.trim();
  return {
    ok: true,
    hash: createHash("sha256").update(output).digest("hex"),
    output: output.slice(0, CHECK_OUTPUT_KEPT),
    ...(match ? { matched: matches(match, output) } : {}),
  };
}

function shown(output: string): string {
  if (!output) return "(empty)";
  return output.length > SHOWN ? `${output.slice(0, SHOWN)}…` : output;
}

/** What follows the reminder's text when its output changed: the current output, nothing stored. */
export function changedText(now: string): string {
  return `Check output now:\n${shown(now)}`;
}

/** What follows the reminder's text when it stopped checking because its time was up. */
export function expiredText(id: string): string {
  return [
    "Stopped checking: its time is up.",
    `If it is still worth waiting for, set it again with a longer --for (or --for forever); otherwise tell whoever asked, if they are still waiting. (${id} is gone.)`,
  ].join("\n");
}

/** What follows the reminder's text when the command keeps failing. */
export function failingText(failures: number, error: string, id: string): string {
  return [
    `The check has failed ${failures} times in a row; it keeps running, and you won't hear about it again until it works once.`,
    `Last error: ${error}`,
    `To fix the command, run "reminder edit ${id} --check '<command>'"; if it is no longer needed, cancel it.`,
  ].join("\n");
}
