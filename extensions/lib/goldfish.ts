/**
 * `egm_goldfish` — zero-context Goldfish reviewer spawning.
 *
 * Fans reviewer personas out as fresh `pi --print` child processes restricted
 * to read-only tools, collects their findings, tallies severities
 * deterministically, and writes a consolidated report file (artifact-first:
 * the tool result only carries the report path and a summary, never the full
 * report content).
 *
 * With `async: true` in a `tui`/`rpc` session the call reserves the report
 * path, runs the same fan-out in the background and returns a handle at once;
 * when the last child exits the pass writes the report and wakes the session
 * with one message (goldfish-async.ts holds the pure shaping).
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
  getGoldfishTimeoutMs,
  nextAvailableReportPath,
  resolveArtifactPath,
} from "./artifact-dir.ts";
import {
  buildAllFailedText,
  buildAsyncStartedResult,
  buildOneShotNotice,
  buildSummaryLines,
  combineSignals,
  completePass,
  countOk,
  createGoldfishHandle,
  type InFlightPass,
  PassRegistry,
  type ReviewerOutcome,
  reserveReportPath,
  runsAsync,
} from "./goldfish-async.ts";
import { resolvePersona, resolveStandard, type ResolvedResource } from "./paths.ts";
import { runPool } from "./worker-run.ts";

const CHILD_TOOLS = "read,grep,find,ls";
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type ThinkingLevel = (typeof THINKING_LEVELS)[number];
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

type ReviewerStatus = "ok" | "timeout" | "error";

interface ChildOutcome {
  reviewer: ResolvedResource;
  standard?: ResolvedResource;
  status: ReviewerStatus;
  stdout: string;
  stderrTail?: string;
  exitCode?: number | null;
  errorMessage?: string;
}

/** In-flight async passes of this process; nothing here is persisted. */
const inFlightPasses = new PassRegistry();

/** Child outcomes reduced to canonical reviewer names (what the shared shaping takes). */
function toReviewerOutcomes(outcomes: ChildOutcome[]): ReviewerOutcome[] {
  return outcomes.map((outcome) => ({
    reviewer: outcome.reviewer.canonicalName,
    status: outcome.status,
    stdout: outcome.stdout,
    stderrTail: outcome.stderrTail,
    errorMessage: outcome.errorMessage,
  }));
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

interface ChildResult {
  status: ReviewerStatus;
  stdout: string;
  stderrTail?: string;
  exitCode?: number | null;
  errorMessage?: string;
}

/**
 * Run one `pi --print` reviewer child. Resolves (never rejects); failures are
 * encoded in `status`. Kills the child on timeout (SIGTERM then SIGKILL after
 * 5s) and on outer abort.
 *
 * `thinking` and `model` become `--thinking <level>` / `--model <value>` when
 * set (in that order, after the tools flag, before the prompt); when unset the
 * child inherits the calling session's settings.
 */
function runGoldfishChild(
  piBinary: string,
  prompt: string,
  workspaceRoot: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  childOptions: { thinking?: ThinkingLevel; model?: string } = {},
): Promise<ChildResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";

    const argv = ["--print", "--no-session", "--tools", CHILD_TOOLS];
    if (childOptions.thinking) {
      argv.push("--thinking", childOptions.thinking);
    }
    if (childOptions.model) {
      argv.push("--model", childOptions.model);
    }
    argv.push(prompt);

    const child = spawn(piBinary, argv, {
      cwd: workspaceRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const finish = (status: ReviewerStatus, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onOuterAbort);
      resolve({
        status,
        stdout,
        stderrTail: stderr ? stderr.slice(-STDERR_TAIL_CHARS) : undefined,
        exitCode: child.exitCode,
        errorMessage,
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

function buildReport(options: {
  targetFile: string;
  range?: string;
  mode: string;
  semanticTarget?: string;
  outcomes: ChildOutcome[];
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
    lines.push(`  - ${outcome.reviewer.canonicalName} (${outcome.status})${standardNote}`);
  }
  lines.push("");
  for (const outcome of options.outcomes) {
    lines.push(`## ${outcome.reviewer.canonicalName} (${outcome.status})`);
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

/**
 * Register the `egm_goldfish` tool. Runs reviewer children with bounded
 * concurrency (`EGM_GOLDFISH_MAX_CONCURRENT`, default 3) and per-child timeout
 * (`EGM_GOLDFISH_TIMEOUT_MS`, default 900000 ms).
 */
export function registerGoldfishTool(pi: ExtensionAPI): void {
  // Quit, reload or session switch: kill every background pass and wake nothing.
  pi.on("session_shutdown", () => inFlightPasses.abortAll());

  pi.registerTool({
    name: "egm_goldfish",
    label: "EGM Goldfish",
    description:
      "Spawn zero-context Goldfish reviewer subprocesses (fresh `pi --print` processes restricted to read tools) over a target document range. Fans reviewers out in parallel, writes a consolidated findings report file (per the configured artifact layout; pass `slug` to file it under <artifact-dir>/egm/<slug>/), and returns the report path plus a summary. Never returns full report content (artifact-first): read the report file for details. With `async: true` the call returns a handle and the report path at once and wakes the session with the result when the reviewers finish.",
    parameters: GoldfishParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const workspaceRoot = ctx.cwd;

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

      // Bounded-concurrency fan-out over one signal (the turn's, or a pass's).
      const fanOut = (fanOutSignal: AbortSignal | undefined): Promise<ChildOutcome[]> =>
        runPool(
          planned,
          concurrency,
          (plan, poolSignal) =>
            runGoldfishChild(piBinary, plan.prompt, workspaceRoot, timeoutMs, poolSignal, {
              thinking,
              model,
            }),
          fanOutSignal,
        ).then((results) =>
          results.map((result, index) => ({
            reviewer: planned[index].reviewer,
            standard: planned[index].standard,
            ...result,
          })),
        );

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
          .then((childOutcomes) =>
            completePass(pass, toReviewerOutcomes(childOutcomes), {
              registry: inFlightPasses,
              writeReport: (target) =>
                withFileMutationQueue(target, () =>
                  writeFile(target, buildReport({ ...reportOptions, outcomes: childOutcomes }), "utf8"),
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
      const reviewerOutcomes = toReviewerOutcomes(outcomes);

      if (countOk(reviewerOutcomes) === 0) {
        throw new Error(buildAllFailedText(reviewerOutcomes));
      }

      const reportTargetPath = resolveReportTargetPath();
      const reportPath = await withFileMutationQueue(reportTargetPath, async () => {
        const unique = nextAvailableReportPath(
          path.dirname(reportTargetPath),
          path.basename(reportTargetPath),
        );
        await writeFile(unique, buildReport({ ...reportOptions, outcomes }), "utf8");
        return unique;
      });

      const summary = buildSummaryLines(reviewerOutcomes, reportPath);
      const text =
        params.async === true ? `${summary.text}\n${buildOneShotNotice(ctx.mode)}` : summary.text;
      return {
        content: [{ type: "text" as const, text }],
        details: { reportPath, reviewers: summary.reviewers },
      };
    },
  });
}
