/**
 * Host-free Goldfish reviewer logic: rate-limit detection, the two-phase
 * reviewer batch (bounded fan-out, then one lone retry per rate-limited
 * reviewer), and the report / tool-result text builders.
 *
 * Imports only the import-free child-events.ts (for the reviewer child's argv
 * shaping and the `Usage:` line format) and goldfish-args.ts (for the reviewer
 * label that carries the child's tool-call count), so the offline unit suite
 * can still exercise the batch and report behaviour with a fake runner;
 * `goldfish.ts` owns the real child.
 */
import { formatReviewerLabel, type ToolCallCount } from "./goldfish-args.ts";
import { formatUsageLine, type ChildUsage } from "./child-events.ts";

export type ReviewerStatus = "ok" | "timeout" | "error";

/**
 * What one `pi --mode json --no-session` child produced. `stderr` is the
 * complete capture; the tail is what reports show. `usage`/`seconds` are the
 * child's token usage and wall-clock time from its JSON event stream (JSON
 * mode records them for every child, failed ones included).
 */
export interface GoldfishChildResult {
  status: ReviewerStatus;
  stdout: string;
  stderr: string;
  stderrTail?: string;
  exitCode?: number | null;
  errorMessage?: string;
  usage?: ChildUsage;
  seconds?: number;
  /** Executed tool calls from the child guard's stderr marker (absent: unknown). */
  calls?: ToolCallCount;
}

/** One reviewer's final result in the batch, in input order. */
export interface ReviewerOutcome {
  status: ReviewerStatus;
  stdout: string;
  stderrTail?: string;
  exitCode?: number | null;
  errorMessage?: string;
  retried: boolean;
  usage?: ChildUsage;
  seconds?: number;
  /** Executed tool calls from the child guard's stderr marker (absent: unknown). */
  calls?: ToolCallCount;
}

export const RETRIED_NOTE = "retried once after a rate limit";

/** Collapse every whitespace run to one space and trim the ends. */
export function singleLine(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Rate-limit detection
// ---------------------------------------------------------------------------

// `429` on its own: not glued to a longer number or word, and not a file or
// line reference (`file.ts:429:13`, `line 429`).
const HTTP_429 = /(?<![\w.:])(?<!\bline\s+)429(?!\w)/;
const RATE_LIMIT_WORDING = /\brate[\s_-]*limit|too many requests|throttl/i;
// `1302` in a code position: a `code` key/word right before it, or in brackets, or opening a line.
const CODE_1302 =
  /(?<!\w)["']?code["']?\s*[:=]?\s*["']?1302(?!\w)|(?<!\w)(?:[[(]|^)\s*1302(?!\w)/im;

/**
 * Whether a child's result looks like a provider rate limit: only for `error`,
 * decided over the complete stderr and (JSON mode surfaces provider errors in
 * the settled error message, not on stderr) the error message. Either a
 * standalone HTTP `429` together with rate-limit wording, or provider code
 * `1302` in a code position.
 */
export function isRateLimited(result: {
  status: ReviewerStatus;
  stderr?: string;
  errorMessage?: string;
}): boolean {
  if (result.status !== "error") {
    return false;
  }
  const evidence = `${result.stderr ?? ""}\n${result.errorMessage ?? ""}`;
  if (CODE_1302.test(evidence)) {
    return true;
  }
  return HTTP_429.test(evidence) && RATE_LIMIT_WORDING.test(evidence);
}

// ---------------------------------------------------------------------------
// Reviewer batch
// ---------------------------------------------------------------------------

export interface RunReviewerBatchOptions<Plan> {
  plans: Plan[];
  /** Runs one child for a plan; resolves (never rejects), failures encoded in `status`. */
  run: (plan: Plan) => Promise<GoldfishChildResult>;
  /** First-attempt concurrency. */
  concurrency: number;
  /** Wait before each retry. */
  backoffMs: number;
  /** Injectable wait; the batch ends it early when `signal` aborts. */
  wait: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/**
 * Run every plan once with bounded concurrency, then rerun each rate-limited
 * plan exactly once, one at a time and only after every first attempt has
 * resolved, waiting `backoffMs` before each retry. Resolves with one outcome
 * per plan in input order; rejects when `signal` is or becomes aborted around
 * the retries (an abort during a retry child resolves through `run` first).
 */
export async function runReviewerBatch<Plan>(
  options: RunReviewerBatchOptions<Plan>,
): Promise<ReviewerOutcome[]> {
  const { plans, run, concurrency, backoffMs, wait, signal } = options;
  const firsts: GoldfishChildResult[] = [];
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, plans.length) }, async () => {
    while (nextIndex < plans.length) {
      const index = nextIndex++;
      firsts[index] = await run(plans[index]);
    }
  });
  await Promise.all(workers);

  const outcomes: ReviewerOutcome[] = firsts.map((first) => toOutcome(first, false));

  const retryIndexes = firsts
    .map((first, index) => (isRateLimited(first) ? index : -1))
    .filter((index) => index >= 0);
  for (const index of retryIndexes) {
    signal?.throwIfAborted();
    await waitForBackoff(backoffMs, wait, signal);
    const retry = await run(plans[index]);
    const first = firsts[index];
    outcomes[index] =
      retry.status === "ok" ? toOutcome(retry, true) : failedRetryOutcome(retry, first);
  }
  if (retryIndexes.length > 0) {
    signal?.throwIfAborted();
  }
  return outcomes;
}

function toOutcome(result: GoldfishChildResult, retried: boolean): ReviewerOutcome {
  const { status, stdout, stderrTail, exitCode, errorMessage, usage, seconds, calls } = result;
  return { status, stdout, stderrTail, exitCode, errorMessage, retried, usage, seconds, calls };
}

function failedRetryOutcome(
  retry: GoldfishChildResult,
  first: GoldfishChildResult,
): ReviewerOutcome {
  const firstTail = singleLine(first.stderrTail);
  const firstAttempt = `${first.errorMessage ?? "timed out"}${firstTail ? ` — ${firstTail}` : ""}`;
  return {
    status: retry.status,
    stdout: retry.stdout,
    stderrTail: first.stderrTail,
    exitCode: retry.exitCode,
    errorMessage: `${retry.errorMessage ?? "timed out"} (${RETRIED_NOTE}; first attempt: ${firstAttempt})`,
    retried: true,
    // The final attempt's usage and tool-call count: it is the child whose status stands.
    usage: retry.usage,
    seconds: retry.seconds,
    calls: retry.calls,
  };
}

/** Wait the backoff, ending immediately (rejecting) when `signal` aborts. */
async function waitForBackoff(
  ms: number,
  wait: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!signal) {
    await wait(ms);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    wait(ms).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("aborted by user");
}

// ---------------------------------------------------------------------------
// Report and tool-result text
// ---------------------------------------------------------------------------

interface NamedOutcome extends ReviewerOutcome {
  reviewer: { canonicalName: string };
  standard?: { canonicalName: string };
}

/** Tool-call count a fixture or legacy caller may omit: the unknown count. */
const NO_CALLS: ToolCallCount = { toolCalls: null, capReached: false };

/** Build the consolidated markdown report. */
export function buildGoldfishReport(options: {
  targetFile: string;
  range?: string;
  mode: string;
  semanticTarget?: string;
  outcomes: NamedOutcome[];
}): string {
  const lines: string[] = [];
  lines.push("# Goldfish Review Report");
  lines.push("");
  lines.push(`- Target: ${options.targetFile}`);
  lines.push(`- Range: ${options.range ?? "full file"}`);
  lines.push(`- Mode: ${options.mode}`);
  lines.push(`- Date: ${new Date().toISOString()}`);
  if (options.semanticTarget) {
    lines.push(`- Semantic target: ${options.semanticTarget}`);
  }
  lines.push("- Reviewers:");
  for (const outcome of options.outcomes) {
    const standardNote = outcome.standard ? ` (standard: ${outcome.standard.canonicalName})` : "";
    const retriedNote = outcome.retried ? ` (${RETRIED_NOTE})` : "";
    const usageNote = outcome.usage
      ? ` — ${formatUsageLine(outcome.usage, outcome.seconds ?? 0)}`
      : "";
    const label = formatReviewerLabel(
      outcome.reviewer.canonicalName,
      outcome.status,
      outcome.calls ?? NO_CALLS,
    );
    lines.push(`  - ${label}${retriedNote}${standardNote}${usageNote}`);
  }
  lines.push("");
  for (const outcome of options.outcomes) {
    const heading = formatReviewerLabel(
      outcome.reviewer.canonicalName,
      outcome.status,
      outcome.calls ?? NO_CALLS,
      outcome.retried ? RETRIED_NOTE : "",
    );
    lines.push(`## ${heading}`);
    lines.push("");
    lines.push(outcome.stdout.trim().length > 0 ? outcome.stdout.trimEnd() : "(no output)");
    if (outcome.status !== "ok") {
      if (outcome.stderrTail) {
        lines.push("");
        lines.push("(stderr tail)");
        lines.push(outcome.stderrTail);
      }
      if (outcome.errorMessage) {
        lines.push("");
        lines.push(`(error: ${outcome.errorMessage})`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** One `<name> (<status>) — <Usage: …>` line per reviewer that recorded usage. */
export function usageLines(
  outcomes: Array<
    Pick<ReviewerOutcome, "status" | "usage" | "seconds"> & {
      reviewer: string | { canonicalName: string };
    }
  >,
): string[] {
  return outcomes.flatMap((o) => {
    if (o.usage === undefined) return [];
    const name = typeof o.reviewer === "string" ? o.reviewer : o.reviewer.canonicalName;
    return [`${name} (${o.status}) — ${formatUsageLine(o.usage, o.seconds ?? 0)}`];
  });
}

/** Per-reviewer detail for the tool result and the all-failed message: errorMessage, else stderrTail. */
function outcomeDetail(outcome: ReviewerOutcome): string {
  return singleLine(outcome.errorMessage) || singleLine(outcome.stderrTail);
}

/** ` (retried once after a rate limit)` after a status in the tool result's lines. */
function retriedSuffix(outcome: ReviewerOutcome): string {
  return outcome.retried ? ` (${RETRIED_NOTE})` : "";
}

/** The `All N egm_goldfish reviewers failed.` error thrown when no reviewer succeeded. */
export function buildAllFailedMessage(outcomes: NamedOutcome[]): string {
  const lines = outcomes.map((o) => {
    const status = o.retried ? `${o.status}, ${RETRIED_NOTE}` : o.status;
    return `${o.reviewer.canonicalName} (${status}): ${outcomeDetail(o) || "no output"}`;
  });
  return [
    `All ${outcomes.length} egm_goldfish reviewers failed.`,
    lines.join("\n"),
    ...usageLines(outcomes),
  ].join("\n");
}

/** The tool result's text: summary line, optional retried line, then one line per failed reviewer. */
export function buildToolResultText(options: {
  reportPath: string;
  okCount: number;
  outcomes: NamedOutcome[];
  tally: { blocker: number; major: number; nit: number };
}): string {
  const failed = options.outcomes.filter((o) => o.status !== "ok");
  const { blocker, major, nit } = options.tally;
  const lines = [
    `Findings written to ${options.reportPath}. Reviewers: ${options.okCount} ok, ${failed.length} failed. Findings tally: ${blocker} Blocker, ${major} Major, ${nit} Nit.`,
  ];
  const retried = options.outcomes.filter((o) => o.retried);
  if (retried.length > 0) {
    lines.push(
      `Retried once after a rate limit: ${retried.map((o) => o.reviewer.canonicalName).join(", ")}.`,
    );
  }
  for (const outcome of failed) {
    lines.push(
      `Reviewer ${outcome.reviewer.canonicalName}: ${outcome.status}${retriedSuffix(outcome)} — ${outcomeDetail(outcome) || "no stderr captured"}`,
    );
  }
  lines.push(...usageLines(options.outcomes));
  return lines.join("\n");
}
