/**
 * `egm_goldfish` async mode: result shaping, report-path reservation and the
 * in-flight pass registry. Pure module (node builtins and the package's
 * builtin-only modules only, including the import-free goldfish-review.ts,
 * whose `singleLine`, `ReviewerStatus`, `RETRIED_NOTE` and `usageLines` are
 * shared here so the blocking and async paths cannot drift): the tool code in goldfish.ts
 * applies the host's file-mutation serialiser and `pi.sendMessage` around
 * these parts, and the blocking call's summary comes from here too.
 */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChildUsage } from "./child-events.ts";
import type { ToolCallCount } from "./goldfish-args.ts";
import { nextAvailableReportPath } from "./artifact-dir.ts";
import {
  RETRIED_NOTE,
  singleLine,
  usageLines,
  type ReviewerStatus,
} from "./goldfish-review.ts";

/** `customType` of the one wake message a pass sends when its reviewers finish. */
export const GOLDFISH_WAKE_CUSTOM_TYPE = "egm_goldfish_result";

export type SessionMode = "tui" | "rpc" | "json" | "print";

export interface Tally {
  blocker: number;
  major: number;
  nit: number;
}

/** One reviewer's result, reduced to what the summary needs (no persona paths). */
export interface ReviewerOutcome {
  reviewer: string;
  status: ReviewerStatus;
  stdout: string;
  stderrTail?: string;
  errorMessage?: string;
  /** Present (true) when the reviewer was rerun once after a rate limit. */
  retried?: boolean;
  /** Token usage of the reviewer child, recorded from its JSON event stream. */
  usage?: ChildUsage;
  /** Wall-clock seconds the child ran. */
  seconds?: number;
  /** Executed tool calls from the child guard's stderr marker (absent: unknown). */
  calls?: ToolCallCount;
}

/** `details.reviewers` entry of the blocking call and of the wake. */
export interface ReviewerResult extends Tally {
  reviewer: string;
  status: ReviewerStatus;
  /** Present (true) only for a reviewer that was retried after a rate limit. */
  retried?: true;
  /** Executed tool calls from the child guard's stderr marker; null when unknown. */
  toolCalls?: number | null;
  /** Whether the child hit its `maxToolCalls` cap. */
  capReached?: boolean;
  model?: string;
  calls?: number;
  input?: number;
  cacheRead?: number;
  output?: number;
  cost?: number;
  seconds?: number;
}

export interface WakeMessage {
  customType: typeof GOLDFISH_WAKE_CUSTOM_TYPE;
  content: string;
  display: true;
  details: {
    handle: string;
    reportPath: string | null;
    reviewers: ReviewerResult[];
  };
}

export const HANDLE_PATTERN = /^gf-[0-9a-f]{12}$/;

/** Opaque, unique handle for one async pass (`gf-` + 6 random bytes). */
export function createGoldfishHandle(): string {
  return `gf-${randomBytes(6).toString("hex")}`;
}

/** Only `async: true` in a `tui` or `rpc` session runs async; one-shot sessions run sync. */
export function runsAsync(asyncRequested: boolean, mode: SessionMode): boolean {
  return asyncRequested && (mode === "tui" || mode === "rpc");
}

/** Last content line of a one-shot session that requested `async: true`. */
export function buildOneShotNotice(mode: SessionMode): string {
  return `async: true was requested, but this session (mode: ${mode}) ends with the turn, so the review ran synchronously.`;
}

/** `details` of the immediate result: every requested reviewer is still `pending`. */
export interface AsyncStartedDetails {
  async: true;
  handle: string;
  reportPath: string;
  reviewers: Array<{ reviewer: string; status: "pending" }>;
}

/** What an `async: true` call returns at once: handle, reserved report path, pending reviewers. */
export function buildAsyncStartedResult(options: {
  handle: string;
  reportPath: string;
  reviewers: string[];
}): { content: Array<{ type: "text"; text: string }>; details: AsyncStartedDetails } {
  const text = [
    "Async Goldfish review started.",
    `Handle: ${options.handle}.`,
    `Report will be written to ${options.reportPath}.`,
    `Reviewers (${options.reviewers.length}, all pending): ${options.reviewers.join(", ")}.`,
    "This call returns now; the session is notified with the result when the reviewers finish.",
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    details: {
      async: true,
      handle: options.handle,
      reportPath: options.reportPath,
      reviewers: options.reviewers.map((reviewer) => ({ reviewer, status: "pending" })),
    },
  };
}

/** Placeholder left at the reserved path until the pass writes (or removes) it. */
export function buildReportPlaceholder(handle: string): string {
  return [
    "# Goldfish Review Report",
    "",
    `- Status: review in progress (handle: ${handle}). This file is replaced by the report when the reviewers finish.`,
    "",
  ].join("\n");
}

/**
 * Pick the report path with the blocking call's collision rule and create it
 * at once as a placeholder, so a later call (which only checks whether the
 * file exists) cannot pick the same name. Returns the created file's path.
 */
export async function reserveReportPath(targetPath: string, handle: string): Promise<string> {
  const reserved = nextAvailableReportPath(path.dirname(targetPath), path.basename(targetPath));
  await writeFile(reserved, buildReportPlaceholder(handle), "utf8");
  return reserved;
}

/** Deterministic severity tally: count `Severity: <level>` markers in one report. */
export function tallySeverities(text: string): Tally {
  const tally = { blocker: 0, major: 0, nit: 0 };
  const pattern = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?[ \t]*severity:[ \t]*(blocker|major|nit)\b/gim;
  for (const match of text.matchAll(pattern)) {
    const level = match[1]?.toLowerCase();
    if (level === "blocker" || level === "major" || level === "nit") {
      tally[level] += 1;
    }
  }
  return tally;
}

/** Per-reviewer tallies in the caller's order, with each child's usage when recorded. */
export function tallyOutcomes(outcomes: ReviewerOutcome[]): ReviewerResult[] {
  return outcomes.map((outcome) => ({
    reviewer: outcome.reviewer,
    status: outcome.status,
    ...(outcome.retried ? { retried: true as const } : {}),
    ...tallySeverities(outcome.stdout),
    ...(outcome.calls ? { toolCalls: outcome.calls.toolCalls, capReached: outcome.calls.capReached } : {}),
    ...(outcome.usage
      ? {
          model: outcome.usage.model,
          calls: outcome.usage.calls,
          input: outcome.usage.input,
          cacheRead: outcome.usage.cacheRead,
          output: outcome.usage.output,
          cost: outcome.usage.cost,
          seconds: outcome.seconds,
        }
      : {}),
  }));
}

function sumTallies(reviewers: Tally[]): Tally {
  return reviewers.reduce(
    (sum, entry) => ({
      blocker: sum.blocker + entry.blocker,
      major: sum.major + entry.major,
      nit: sum.nit + entry.nit,
    }),
    { blocker: 0, major: 0, nit: 0 },
  );
}

/** Reviewers with status `ok`. */
export function countOk(outcomes: ReviewerOutcome[]): number {
  return outcomes.filter((o) => o.status === "ok").length;
}

/** The blocking call's summary: the report line, then one line per failed reviewer. */
export function buildSummaryLines(
  outcomes: ReviewerOutcome[],
  reportPath: string,
): { okCount: number; reviewers: ReviewerResult[]; text: string } {
  const reviewers = tallyOutcomes(outcomes);
  const total = sumTallies(reviewers);
  const failed = outcomes.length - countOk(outcomes);
  const lines = [
    `Findings written to ${reportPath}. Reviewers: ${countOk(outcomes)} ok, ${failed} failed. Findings tally: ${total.blocker} Blocker, ${total.major} Major, ${total.nit} Nit.`,
  ];
  const retried = outcomes.filter((o) => o.retried);
  if (retried.length > 0) {
    lines.push(`Retried once after a rate limit: ${retried.map((o) => o.reviewer).join(", ")}.`);
  }
  for (const failed of outcomes.filter((o) => o.status !== "ok")) {
    const detail =
      singleLine(failed.errorMessage) || singleLine(failed.stderrTail) || "no stderr captured";
    const retriedNote = failed.retried ? ` (${RETRIED_NOTE})` : "";
    lines.push(`Reviewer ${failed.reviewer}: ${failed.status}${retriedNote} — ${detail}`);
  }
  lines.push(...usageLines(outcomes));
  return { okCount: countOk(outcomes), reviewers, text: lines.join("\n") };
}

/** The blocking call's error text when no reviewer is `ok`. */
export function buildAllFailedText(outcomes: ReviewerOutcome[]): string {
  const tails = outcomes
    .map((o) => {
      const status = o.retried ? `${o.status}, ${RETRIED_NOTE}` : o.status;
      return `${o.reviewer} (${status}): ${singleLine(o.errorMessage) || singleLine(o.stderrTail) || "no output"}`;
    })
    .join("\n");
  const usage = usageLines(outcomes);
  return [
    `All ${outcomes.length} egm_goldfish reviewers failed.`,
    tails,
    ...(usage.length > 0 ? usage : []),
  ].join("\n");
}

/** The wake for a finished pass: the handle line, then the blocking call's text. */
export function buildWake(
  handle: string,
  outcomes: ReviewerOutcome[],
  reportPath: string | null,
): WakeMessage {
  const reviewers = tallyOutcomes(outcomes);
  const finished = `Goldfish review ${handle} finished.`;
  const body =
    reportPath === null
      ? buildAllFailedText(outcomes)
      : buildSummaryLines(outcomes, reportPath).text;
  return {
    customType: GOLDFISH_WAKE_CUSTOM_TYPE,
    content: `${finished}\n${body}`,
    display: true,
    details: { handle, reportPath, reviewers },
  };
}

/** The wake when the report could not be written: no path, but the tallies still. */
export function buildWakeWriteFailed(
  handle: string,
  outcomes: ReviewerOutcome[],
  reason: string,
): WakeMessage {
  const reviewers = tallyOutcomes(outcomes);
  const total = sumTallies(reviewers);
  const failed = outcomes.length - countOk(outcomes);
  const content = [
    `Goldfish review ${handle} finished.`,
    `Report could not be written: ${reason}.`,
    `Reviewers: ${countOk(outcomes)} ok, ${failed} failed. Findings tally: ${total.blocker} Blocker, ${total.major} Major, ${total.nit} Nit.`,
  ].join("\n");
  return {
    customType: GOLDFISH_WAKE_CUSTOM_TYPE,
    content,
    display: true,
    details: { handle, reportPath: null, reviewers },
  };
}

/**
 * One signal for a pass's children: aborts when either the launching turn's
 * signal aborts or the pass's own controller aborts. The pass's signal alone
 * when the turn provides none.
 */
export function combineSignals(
  turnSignal: AbortSignal | undefined,
  passController: AbortController,
): AbortSignal {
  if (!turnSignal) {
    return passController.signal;
  }
  return AbortSignal.any([turnSignal, passController.signal]);
}

/** An in-flight async pass. */
export interface InFlightPass {
  handle: string;
  reportPath: string;
  controller: AbortController;
}

/** In-memory registry of in-flight passes, keyed by handle. Nothing is persisted. */
export class PassRegistry {
  private readonly passes = new Map<string, InFlightPass>();

  add(pass: InFlightPass): void {
    this.passes.set(pass.handle, pass);
  }

  has(handle: string): boolean {
    return this.passes.has(handle);
  }

  /** Removes the pass; true when it was registered. */
  remove(handle: string): boolean {
    return this.passes.delete(handle);
  }

  /** Shutdown: abort every pass's children and forget them all, so none wakes. */
  abortAll(): void {
    for (const pass of this.passes.values()) {
      pass.controller.abort();
    }
    this.passes.clear();
  }
}

/** Host operations the completion step needs; the tool code binds them. */
export interface CompletionDeps {
  registry: PassRegistry;
  /** Writes the final report to the reserved path (inside the serialiser). */
  writeReport: (reportPath: string) => Promise<void>;
  /** Deletes the placeholder when no reviewer is `ok`. */
  removePlaceholder: (reportPath: string) => Promise<void>;
  /** Sends the wake; a throw or rejection is swallowed. */
  sendWake: (wake: WakeMessage) => void | Promise<void>;
}

function errorReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Completion of one pass. A pass that is no longer registered (shutdown) does
 * nothing, so it wakes nothing and keeps its placeholder. Otherwise: no `ok`
 * reviewer removes the placeholder, else the report is written; then the pass
 * leaves the registry and exactly one wake goes out. A failed placeholder
 * removal or report write becomes the wake's `Report could not be written`
 * text instead of an error.
 */
export async function completePass(
  pass: InFlightPass,
  outcomes: ReviewerOutcome[],
  deps: CompletionDeps,
): Promise<void> {
  if (!deps.registry.has(pass.handle)) {
    return;
  }
  let wake: WakeMessage;
  try {
    if (countOk(outcomes) === 0) {
      await deps.removePlaceholder(pass.reportPath);
      wake = buildWake(pass.handle, outcomes, null);
    } else {
      await deps.writeReport(pass.reportPath);
      wake = buildWake(pass.handle, outcomes, pass.reportPath);
    }
  } catch (error) {
    wake = buildWakeWriteFailed(pass.handle, outcomes, errorReason(error));
  }
  if (!deps.registry.remove(pass.handle)) {
    return;
  }
  try {
    await deps.sendWake(wake);
  } catch {
    // The session is gone or the send failed: a dropped wake is never thrown.
  }
}
