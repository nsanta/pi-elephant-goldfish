/**
 * `egm_goldfish` — zero-context Goldfish reviewer spawning.
 *
 * Fans reviewer personas out as fresh `pi --mode json --no-session` child
 * processes restricted to read-only tools, collects their findings from the
 * JSON event stream, tallies severities deterministically, records each
 * child's token usage, and writes a consolidated report file (artifact-first:
 * the tool result only carries the report path and a summary, never the full
 * report content). A child that dies on a provider rate limit is rerun once,
 * alone, after `EGM_GOLDFISH_RETRY_BACKOFF_MS` (see goldfish-review.ts).
 * Callers can narrow each child's `tools` to a subset of `read,grep,find,ls`
 * and bound its tool calls with `maxToolCalls`: a guard extension loaded into
 * the child with `-e` refuses the call after the cap and reports the executed
 * count in a stderr marker (goldfish-args.ts holds the argument shaping).
 *
 * With `async: true` in a `tui`/`rpc` session the call reserves the report
 * path, runs the same two-phase batch (bounded first attempts, then lone
 * rate-limit retries) in the background and returns a handle at once; when the
 * batch resolves the pass writes the report and wakes the session with one
 * message (goldfish-async.ts holds the pure shaping).
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getGoldfishMaxConcurrent,
  getGoldfishRetryBackoffMs,
  getGoldfishTimeoutMs,
  nextAvailableReportPath,
  resolveArtifactPath,
} from "./artifact-dir.ts";
import {
  buildAllFailedMessage,
  buildGoldfishReport,
  buildToolResultText,
  runReviewerBatch,
  type GoldfishChildResult,
  type ReviewerOutcome as BatchReviewerOutcome,
  type ReviewerStatus,
} from "./goldfish-review.ts";
import {
  buildAsyncStartedResult,
  buildOneShotNotice,
  combineSignals,
  completePass,
  createGoldfishHandle,
  type InFlightPass,
  type ReviewerOutcome as SummaryReviewerOutcome,
  PassRegistry,
  reserveReportPath,
  runsAsync,
  tallySeverities,
} from "./goldfish-async.ts";
import { resolvePersona, resolveStandard, type ResolvedResource } from "./paths.ts";
import {
  readMarker,
  resolveToolArgs,
  stripMarkerLines,
  type NormalizedToolArgs,
} from "./goldfish-args.ts";
import {
  THINKING_LEVELS,
  buildReviewerArgv,
  elapsedSeconds,
  settleChild,
  type ThinkingLevel,
} from "./child-events.ts";

const STDERR_TAIL_CHARS = 500;
const KILL_ESCALATION_MS = 5_000;

const PI_UNAVAILABLE_GUIDANCE =
  "The pi binary is unavailable, so zero-context Goldfish review cannot run. Stop and tell the user: a review in the same context is not a Goldfish review.";

const GoldfishParams = Type.Object({
  reviewers: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: 12,
    description:
      "Persona shortnames (e.g. zoom_out, design_critic) or persona file paths (absolute, or relative to the workspace root). 1-12 reviewers.",
  }),
  targetFile: Type.String({
    description: "The document under review (absolute path, or relative to the workspace root).",
  }),
  range: Type.Optional(
    Type.String({
      description:
        'Target range within the document, e.g. "12-48". Omit or use "full file" for the whole file.',
    }),
  ),
  semanticTarget: Type.Optional(
    Type.String({
      description:
        "Descriptive targeting string passed through to reviewers, e.g. 'the error-handling subsections'.",
    }),
  ),
  standards: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Map of reviewer input name (as given in `reviewers`) to a document standard shortname or standard file path that reviewer must enforce.",
    }),
  ),
  goldfishContext: Type.Optional(
    Type.Array(Type.String(), {
      description: "Baseline reading list (file paths) each reviewer reads before judging.",
    }),
  ),
  tools: Type.Optional(
    Type.String({
      description:
        "Comma-separated subset of read,grep,find,ls each reviewer child may use; only narrows (default: read,grep,find,ls).",
    }),
  ),
  maxToolCalls: Type.Optional(
    Type.Integer({
      minimum: 1,
      description:
        "Maximum tool calls each reviewer child may execute. At the cap, further calls are refused and the child is told to write its findings from what it has read. Default: 40.",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("review"), Type.Literal("brainstorm")], {
      default: "review",
      description:
        "Reviewer mode. review: audit and report findings. brainstorm: same rigor, generative focus.",
    }),
  ),
  outputFileName: Type.Optional(
    Type.String({
      description:
        "Report file name (a number is appended if the file already exists). Placed per the configured artifact layout: structured (default) puts it in <artifact-dir>/egm/<slug>/, flat puts it in <artifact-dir>/.",
    }),
  ),
  slug: Type.Optional(
    Type.String({
      description:
      "Feature slug for the structured artifact layout (kebab-cased; e.g. the design's short name). Structured mode (the default) writes the report to <artifact-dir>/egm/<slug>/; ignored in flat mode.",
    }),
  ),
  thinking: Type.Optional(
    Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), {
      description:
        "Thinking level for every reviewer child, passed as `--thinking <level>`: one of off, minimal, low, medium, high, xhigh, max. Omit to make each child inherit the calling session's thinking level. Higher levels cost many more tokens and minutes; see README > Configuration for the measurement.",
    }),
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Model every reviewer child runs on, passed as `--model <value>`: `provider/id` or any model pattern pi resolves. A `:<thinking>` suffix keeps pi's own shorthand meaning; an explicit `thinking` argument still wins. Omit to use the session's model. An unknown model surfaces as that reviewer's `error` status.",
    }),
  ),
  async: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        "Return at once with a handle and the report path, and wake the session with the result when the reviewers finish (synchronous in print/json sessions).",
    }),
  ),
});

/** One reviewer's final outcome in the batch, plus its resolved plan resources. */
interface Outcome extends BatchReviewerOutcome {
  reviewer: ResolvedResource;
  standard?: ResolvedResource;
}

/** In-flight async passes of this process; nothing here is persisted. */
const inFlightPasses = new PassRegistry();

/** Batch outcomes reduced to what the async summary shaping takes. */
function toSummaryOutcome(outcome: Outcome): SummaryReviewerOutcome {
  return {
    reviewer: outcome.reviewer.canonicalName,
    status: outcome.status,
    stdout: outcome.stdout,
    stderrTail: outcome.stderrTail,
    errorMessage: outcome.errorMessage,
    retried: outcome.retried,
    usage: outcome.usage,
    seconds: outcome.seconds,
    calls: outcome.calls,
  };
}

/** Locate an executable `pi` on PATH; null when unresolvable. */
function findPiBinary(): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "pi");
    try {
      fsAccessOk(candidate);
      return candidate;
    } catch {
      // Not executable here; keep scanning.
    }
  }
  return null;
}

function fsAccessOk(file: string): void {
  accessSync(file, constants.X_OK);
}

function killChildEscalating(child: ReturnType<typeof spawn>): void {
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const escalation = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, KILL_ESCALATION_MS);
  escalation.unref?.();
  child.once("close", () => clearTimeout(escalation));
}

/**
 * Run one `pi --mode json --no-session` reviewer child. Resolves (never
 * rejects); failures are encoded in `status`. Kills the child on timeout
 * (SIGTERM then SIGKILL after 5s) and on outer abort. The JSON event stream on
 * stdout yields the review text, the usage and, for a child that exits 0, the
 * status (JSON mode exits 0 on a failed final message). The child's executed
 * tool calls come from the guard's stderr markers only.
 *
 * `childOptions.thinking` / `childOptions.model` become a `--thinking <level>`
 * / `--model <value>` segment in `buildReviewerArgv`'s argv (after the tool
 * items); when unset the child inherits the calling session's settings.
 */
function runGoldfishChild(
  piBinary: string,
  prompt: string,
  toolArgs: NormalizedToolArgs,
  workspaceRoot: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  childOptions: { thinking?: ThinkingLevel; model?: string } = {},
): Promise<GoldfishChildResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";

    const child = spawn(piBinary, buildReviewerArgv(prompt, toolArgs, childOptions), {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const finish = (status: ReviewerStatus, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onOuterAbort);
      const settledChild = settleChild(
        { status, errorMessage },
        stdout,
        elapsedSeconds(startedAt, Date.now()),
      );
      resolve({
        status: settledChild.status,
        errorMessage: settledChild.errorMessage,
        stdout: settledChild.text,
        stderr: stderr,
        stderrTail: stderr ? stripMarkerLines(stderr).slice(-STDERR_TAIL_CHARS) : undefined,
        exitCode: child.exitCode,
        usage: settledChild.usage,
        seconds: settledChild.seconds,
        calls: readMarker(stderr),
      });
    };

    const onOuterAbort = () => killChildEscalating(child);
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    const timeout = setTimeout(() => {
      timedOut = true;
      killChildEscalating(child);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish("error", PI_UNAVAILABLE_GUIDANCE);
        return;
      }
      finish("error", err.message);
    });

    child.on("close", (code, signalName) => {
      if (signal?.aborted) {
        finish("error", "aborted by user");
        return;
      }
      if (timedOut) {
        finish("timeout");
        return;
      }
      if (code === 0) {
        finish("ok");
        return;
      }
      finish(
        "error",
        `exited with code ${code ?? "null"}${signalName ? ` (signal ${signalName})` : ""}`,
      );
    });
  });
}

function buildChildPrompt(options: {
  personaPath: string;
  standardPath?: string;
  mode: "review" | "brainstorm";
  targetFile: string;
  range?: string;
  semanticTarget?: string;
  goldfishContext?: string[];
}): string {
  const lines: string[] = [];
  lines.push(
    "You are a Goldfish reviewer subagent: strictly read-only, zero prior conversation context, no chitchat, no narration of your tool usage.",
  );
  lines.push(`First read your persona definition at ${options.personaPath} and adopt it fully.`);
  if (options.standardPath) {
    lines.push(`Then read the evaluation standard at ${options.standardPath} and enforce it.`);
  }
  lines.push(`Mode: ${options.mode}.`);
  const targetParts = [`Target document: ${options.targetFile}`];
  targetParts.push(`[range: ${options.range ?? "full file"}]`);
  if (options.semanticTarget) {
    targetParts.push(`[semantic target: ${options.semanticTarget}]`);
  }
  lines.push(targetParts.join(" "));
  if (options.goldfishContext && options.goldfishContext.length > 0) {
    lines.push(
      `Baseline reading list (read these before judging): ${options.goldfishContext.join(", ")}`,
    );
  }
  lines.push(
    `Audit the target per your persona${options.standardPath ? " and standard" : ""} and report findings as your FINAL message, each in exactly this format:`,
  );
  lines.push("Severity: Blocker|Major|Nit");
  lines.push("Scope: <line range or section heading>");
  lines.push("Description: <the gap>");
  lines.push("Rationale: <why it matters and what to do>");
  lines.push("Findings only. If you find none, your final message must be exactly: No findings.");
  return lines.join("\n");
}

/**
 * Register the `egm_goldfish` tool. Runs reviewer children as a two-phase
 * batch — bounded first attempts (`EGM_GOLDFISH_MAX_CONCURRENT`, default 3),
 * then one lone retry per rate-limited reviewer after a backoff
 * (`EGM_GOLDFISH_RETRY_BACKOFF_MS`, default 30000 ms) — with a per-child
 * timeout (`EGM_GOLDFISH_TIMEOUT_MS`, default 900000 ms).
 */
export function registerGoldfishTool(pi: ExtensionAPI): void {
  // Quit, reload or session switch: kill every background pass and wake nothing.
  pi.on("session_shutdown", () => inFlightPasses.abortAll());

  pi.registerTool({
    name: "egm_goldfish",
    label: "EGM Goldfish",
    description:
      "Spawn zero-context Goldfish reviewer subprocesses (fresh `pi --mode json --no-session` processes restricted to read tools) over a target document range. Fans reviewers out in parallel, writes a consolidated findings report file (per the configured artifact layout; pass `slug` to file it under <artifact-dir>/egm/<slug>/), and returns the report path plus a summary with one `Usage:` line per reviewer (calls, tokens, seconds, model, cost). Never returns full report content (artifact-first): read the report file for details. With `async: true` the call returns a handle and the report path at once and wakes the session with the result when the reviewers finish. A reviewer that dies on a provider rate limit is retried once, alone, after a backoff.",
    parameters: GoldfishParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const workspaceRoot = ctx.cwd;

      // Validate the narrowing arguments first: before any reviewer or standard
      // is resolved, before the pi lookup and before any child is spawned.
      const toolArgs = resolveToolArgs(params);

      // Fail fast on unresolvable reviewers/standards before spawning anything.
      const requestedStandards = new Map<string, ResolvedResource>();
      const standardsMap: Record<string, string> = params.standards ?? {};
      for (const [reviewerName, standardName] of Object.entries(standardsMap)) {
        requestedStandards.set(reviewerName, resolveStandard(standardName, workspaceRoot));
      }

      // pi only warns on an invalid `--thinking` and runs at its default, so the
      // level is checked here, before `pi` is located or any child is spawned.
      if (params.thinking !== undefined && !THINKING_LEVELS.includes(params.thinking)) {
        throw new Error(
          `Invalid egm_goldfish thinking level "${String(params.thinking)}". Valid levels: ${THINKING_LEVELS.join(", ")}.`,
        );
      }
      const thinking = params.thinking;
      const model = params.model?.trim() || undefined;

      const piBinary = findPiBinary();
      if (!piBinary) {
        throw new Error(PI_UNAVAILABLE_GUIDANCE);
      }
      signal?.throwIfAborted();

      const mode = params.mode ?? "review";
      const targetFile = path.isAbsolute(params.targetFile)
        ? params.targetFile
        : path.resolve(workspaceRoot, params.targetFile);
      const goldfishContext = (params.goldfishContext ?? []).map((p) =>
        path.isAbsolute(p) ? p : path.resolve(workspaceRoot, p),
      );

      const timeoutMs = getGoldfishTimeoutMs();
      const concurrency = getGoldfishMaxConcurrent();
      const backoffMs = getGoldfishRetryBackoffMs();

      interface PlannedReviewer {
        reviewer: ResolvedResource;
        standard?: ResolvedResource;
        prompt: string;
      }
      const planned: PlannedReviewer[] = params.reviewers.map((reviewerName) => {
        const reviewer = resolvePersona(reviewerName, workspaceRoot);
        const standard = requestedStandards.get(reviewerName);
        const prompt = buildChildPrompt({
          personaPath: reviewer.absolutePath,
          standardPath: standard?.absolutePath,
          mode,
          targetFile,
          range: params.range,
          semanticTarget: params.semanticTarget,
          goldfishContext,
        });
        return { reviewer, standard, prompt };
      });

      // Two-phase batch: bounded-concurrency first attempts, then one lone
      // retry per rate-limited reviewer, after every first attempt resolved.
      const fanOut = (fanOutSignal: AbortSignal | undefined): Promise<Outcome[]> =>
        runReviewerBatch({
          plans: planned,
          run: (plan) =>
            runGoldfishChild(
              piBinary,
              plan.prompt,
              toolArgs,
              workspaceRoot,
              timeoutMs,
              fanOutSignal,
              { thinking, model },
            ),
          concurrency,
          backoffMs,
          wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          signal: fanOutSignal,
        }).then((results) =>
          results.map((result, index) => ({
            reviewer: planned[index].reviewer,
            standard: planned[index].standard,
            ...result,
          })),
        );

      // Report filename and artifact path (layout-aware).
      const resolveReportTargetPath = () =>
        resolveArtifactPath(workspaceRoot, {
          name: params.outputFileName
            ? path.basename(params.outputFileName)
            : planned.length === 1
              ? `${planned[0].reviewer.canonicalName}_report`
              : "goldfish_review_report",
          slug: params.slug,
          kind: "feature",
        });
      const reportOptions = {
        targetFile,
        range: params.range,
        mode,
        semanticTarget: params.semanticTarget,
      };

      if (runsAsync(params.async === true, ctx.mode)) {
        // Reserve the report file now so no later call picks the same name.
        const handle = createGoldfishHandle();
        const reportTargetPath = resolveReportTargetPath();
        const reportPath = await withFileMutationQueue(reportTargetPath, () =>
          reserveReportPath(reportTargetPath, handle),
        );
        const pass: InFlightPass = { handle, reportPath, controller: new AbortController() };
        inFlightPasses.add(pass);
        void fanOut(combineSignals(signal, pass.controller))
          .then((outcomes) =>
            completePass(pass, outcomes.map(toSummaryOutcome), {
              registry: inFlightPasses,
              writeReport: (target) =>
                withFileMutationQueue(target, () =>
                  writeFile(target, buildGoldfishReport({ ...reportOptions, outcomes }), "utf8"),
                ),
              removePlaceholder: (target) => rm(target),
              sendWake: (wake) => pi.sendMessage(wake, { triggerTurn: true }),
            }),
          )
          .catch(() => {
            inFlightPasses.remove(handle);
          });
        return buildAsyncStartedResult({
          handle,
          reportPath,
          reviewers: planned.map((plan) => plan.reviewer.canonicalName),
        });
      }

      const outcomes = await fanOut(signal);
      signal?.throwIfAborted();

      const okCount = outcomes.filter((o) => o.status === "ok").length;
      if (okCount === 0) {
        throw new Error(buildAllFailedMessage(outcomes));
      }

      const reportTargetPath = resolveReportTargetPath();
      const reportPath = await withFileMutationQueue(reportTargetPath, async () => {
        const unique = nextAvailableReportPath(
          path.dirname(reportTargetPath),
          path.basename(reportTargetPath),
        );
        await writeFile(unique, buildGoldfishReport({ ...reportOptions, outcomes }), "utf8");
        return unique;
      });

      // Severity tally over every captured stdout (deterministic; no dedupe).
      const total = { blocker: 0, major: 0, nit: 0 };
      const perReviewerTally = outcomes.map((outcome) => {
        const tally = tallySeverities(outcome.stdout);
        total.blocker += tally.blocker;
        total.major += tally.major;
        total.nit += tally.nit;
        return tally;
      });

      const resultText = buildToolResultText({ reportPath, okCount, outcomes, tally: total });
      return {
        content: [
          {
            type: "text",
            text:
              params.async === true
                ? `${resultText}\n${buildOneShotNotice(ctx.mode)}`
                : resultText,
          },
        ],
        details: {
          reportPath,
          reviewers: outcomes.map((outcome, index) => ({
            reviewer: outcome.reviewer.canonicalName,
            status: outcome.status,
            retried: outcome.retried,
            blocker: perReviewerTally[index].blocker,
            major: perReviewerTally[index].major,
            nit: perReviewerTally[index].nit,
            toolCalls: outcome.calls?.toolCalls ?? null,
            capReached: outcome.calls?.capReached ?? false,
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
          })),
        },
      };
    },
  });
}
