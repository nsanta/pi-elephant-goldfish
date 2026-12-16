/**
 * `egm_goldfish` — zero-context Goldfish reviewer spawning.
 *
 * Fans reviewer personas out as fresh `pi --print` child processes restricted
 * to read-only tools, collects their findings, tallies severities
 * deterministically, and writes a consolidated report file (artifact-first:
 * the tool result only carries the report path and a summary, never the full
 * report content).
 */
import { writeFile } from "node:fs/promises";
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
  PI_UNAVAILABLE_GUIDANCE,
  findPiBinary,
  runChildProcess,
  type ChildResult,
} from "./child-process.ts";
import {
  buildChildPrompt,
  buildReport,
  singleLine,
  tallySeverities,
  type ReviewerStatus,
} from "./goldfish-report.ts";
import { resolvePersona, resolveStandard, type ResolvedResource } from "./paths.ts";

const CHILD_TOOLS = "read,grep,find,ls";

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
});

interface ChildOutcome {
  reviewer: ResolvedResource;
  standard?: ResolvedResource;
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
 */
function runGoldfishChild(
  piBinary: string,
  prompt: string,
  workspaceRoot: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ChildResult> {
  return runChildProcess({
    binary: piBinary,
    args: ["--print", "--no-session", "--tools", CHILD_TOOLS, prompt],
    cwd: workspaceRoot,
    timeoutMs,
    signal,
    unavailableGuidance: PI_UNAVAILABLE_GUIDANCE,
  });
}

/**
 * Register the `egm_goldfish` tool. Runs reviewer children with bounded
 * concurrency (`EGM_GOLDFISH_MAX_CONCURRENT`, default 3) and per-child timeout
 * (`EGM_GOLDFISH_TIMEOUT_MS`, default 900000 ms).
 */
export function registerGoldfishTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "egm_goldfish",
    label: "EGM Goldfish",
    description:
      "Spawn zero-context Goldfish reviewer subprocesses (fresh `pi --print` processes restricted to read tools) over a target document range. Fans reviewers out in parallel, writes a consolidated findings report file (per the configured artifact layout; pass `slug` to file it under <artifact-dir>/egm/<slug>/), and returns the report path plus a summary. Never returns full report content (artifact-first): read the report file for details.",
    parameters: GoldfishParams,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const workspaceRoot = ctx.cwd;

      // Fail fast on unresolvable reviewers/standards before spawning anything.
      const requestedStandards = new Map<string, ResolvedResource>();
      const standardsMap: Record<string, string> = params.standards ?? {};
      for (const [reviewerName, standardName] of Object.entries(standardsMap)) {
        requestedStandards.set(reviewerName, resolveStandard(standardName, workspaceRoot));
      }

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

      // Bounded-concurrency fan-out.
      const outcomes: ChildOutcome[] = [];
      let nextIndex = 0;
      const workers = Array.from({ length: Math.min(concurrency, planned.length) }, async () => {
        while (nextIndex < planned.length) {
          const index = nextIndex++;
          const plan = planned[index];
          const result = await runGoldfishChild(
            piBinary,
            plan.prompt,
            workspaceRoot,
            timeoutMs,
            signal,
          );
          outcomes[index] = { reviewer: plan.reviewer, standard: plan.standard, ...result };
        }
      });
      await Promise.all(workers);
      signal?.throwIfAborted();

      const okCount = outcomes.filter((o) => o.status === "ok").length;
      const failedOutcomes = outcomes.filter((o) => o.status !== "ok");

      if (okCount === 0) {
        const tails = outcomes
          .map(
            (o) =>
              `${o.reviewer.canonicalName} (${o.status}): ${singleLine(o.errorMessage) || singleLine(o.stderrTail) || "no output"}`,
          )
          .join("\n");
        throw new Error(`All ${outcomes.length} egm_goldfish reviewers failed.\n${tails}`);
      }

      // Severity tally over every captured stdout (deterministic; no dedupe).
      const total = { blocker: 0, major: 0, nit: 0 };
      const perReviewerTally = outcomes.map((outcome) => {
        const tally = tallySeverities(outcome.stdout);
        total.blocker += tally.blocker;
        total.major += tally.major;
        total.nit += tally.nit;
        return tally;
      });

      // Report filename and artifact path (layout-aware).
      const fallbackBase =
        planned.length === 1
          ? `${planned[0].reviewer.canonicalName}_report`
          : "goldfish_review_report";
      const requestedName = params.outputFileName
        ? path.basename(params.outputFileName)
        : fallbackBase;
      const targetPath = resolveArtifactPath(workspaceRoot, {
        name: requestedName,
        slug: params.slug,
        kind: "feature",
      });

      const reportPath = await withFileMutationQueue(
        targetPath,
        async () => {
          const unique = nextAvailableReportPath(path.dirname(targetPath), path.basename(targetPath));
          await writeFile(
            unique,
            buildReport({
              targetFile,
              range: params.range,
              mode,
              semanticTarget: params.semanticTarget,
              outcomes,
            }),
            "utf8",
          );
          return unique;
        },
      );

      const contentLines = [
        `Findings written to ${reportPath}. Reviewers: ${okCount} ok, ${failedOutcomes.length} failed. Findings tally: ${total.blocker} Blocker, ${total.major} Major, ${total.nit} Nit.`,
      ];
      for (const failed of failedOutcomes) {
        const detail =
          singleLine(failed.errorMessage) || singleLine(failed.stderrTail) || "no stderr captured";
        contentLines.push(
          `Reviewer ${failed.reviewer.canonicalName}: ${failed.status} — ${detail}`,
        );
      }

      return {
        content: [{ type: "text", text: contentLines.join("\n") }],
        details: {
          reportPath,
          reviewers: outcomes.map((outcome, index) => ({
            reviewer: outcome.reviewer.canonicalName,
            status: outcome.status,
            blocker: perReviewerTally[index].blocker,
            major: perReviewerTally[index].major,
            nit: perReviewerTally[index].nit,
          })),
        },
      };
    },
  });
}
