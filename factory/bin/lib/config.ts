/**
 * Shared factory paths, configuration and report/surface vocabulary. Every
 * script that reads factory/config.json gets the same `REPO`/`CONFIG` here.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const FACTORY = join(REPO, "factory");
export const JOBS = join(FACTORY, "jobs");
export const BIN = join(FACTORY, "bin");
export const CONFIG = JSON.parse(readFileSync(join(FACTORY, "config.json"), "utf8"));
export const LABELS = CONFIG.labels;
export const BASE = CONFIG.base_branch;
export const MARKER = "<!-- factory -->";
/** Job folder names: the slugified ids `job create` writes (`004-dark-mode`). */
export const JOB_ID = /^[0-9a-z][0-9a-z-]*$/;

export type Job = Record<string, any>;
export type Row = string | number;

// Roles that get a model from config.json `models` as soon as a job exists.
export const BASE_ROLES = ["intake", "spec", "builder", "approver"];
// Roles whose pi-subagents run id the orchestrator may record with `job run`.
export const RUN_ROLES = ["intake", "spec", "builder", "reviewers", "approver", "drift", "forger"];
// Every factory step: (step, agent, the path of its setting in config.json). `code` has one
// setting per tier. This is the one step vocabulary: `job models`, `job check`, `sync`,
// `job spawn`, the dashboard and the docs all read it.
export const STEPS: Array<[string, string, string[]]> = [
  ["intake", "intake", ["models", "intake"]],
  ["spec", "spec-writer", ["models", "spec"]],
  ["builder", "builder", ["models", "builder"]],
  ["approver", "approver", ["models", "approver"]],
  ["code", "reviewer-code", ["routing", "<tier>", "code"]],
  ["ux", "reviewer-ux", ["surface_reviewers", "ui", "ux"]],
  ["ui", "reviewer-ui", ["surface_reviewers", "ui", "ui"]],
  ["security", "reviewer-security", ["surface_reviewers", "security", "security"]],
  ["drift", "drift-reporter", ["models", "drift"]], // optional: a config without it inherits
  ["forger", "forger", ["models", "forger"]], // optional: the HTML reports' prose; a config without it inherits
];
export const STEP_NAMES = STEPS.map(([step]) => step);
export const PI_TIMEOUT = 15;
// The two read-only gh calls of `job check` (the labels, the repo settings) get as long as the install's GH_TIMEOUT.
export const GH_TIMEOUT = 20;

// Reports: HTML projections of a job's markdown, forged on the design contract of
// pi-artifact-forger by the `forger` agent. The script renders the facts and
// validates the result; the agent writes only the prose.
export const REPORT_STAGES = ["needs-human", "merged", "rejected"];
export const CONTRACT_RE = /<!-- contract:artifact-forger v(\d+) -->/;
export const STARTER = ["<!-- GENRE:DASHBOARD STARTER -->", "<!-- /GENRE:DASHBOARD STARTER -->"];
export const KIT = "<!-- GENRE:DOCUMENT KIT -->";
export const UNUSED_CDNS = [
  '<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js"></script>',
  '<script src="https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js"></script>',
];
export const FOOTER =
  "Markdown remains the source of truth — this artifact is a projection for review.";
export const FILE_ORDER = [
  "issue.md",
  "intake.md",
  "spec.md",
  "build.md",
  "decision.md",
  "rejection.md",
];
// The tags the forger may write in prose; any other tag found raw from the issue's
// quoted lines is a leak.
export const PROSE_TAGS = new Set([
  "p",
  "h2",
  "h3",
  "ul",
  "ol",
  "li",
  "a",
  "code",
  "strong",
  "em",
  "b",
  "i",
  "br",
  "div",
  "span",
  "table",
  "thead",
  "tbody",
  "tr",
  "td",
  "th",
  "small",
  "sup",
  "sub",
  "blockquote",
]);

// ---- Python's string helpers, ported ---------------------------------------

/** True when the project turned a surface off: `surface_reviewers.<surface>` is `{}` (or null),
 * so the project has no reviewer for it however intake rates a job. A row with one reviewer and
 * not the other is not off: it's half configured, and `job check` says so. `factory/bin/route`
 * reads the same row. */
export function surfaceOff(surface: string): boolean {
  const row = (CONFIG.surface_reviewers ?? {})[surface];
  return (
    row === null ||
    (typeof row === "object" && !Array.isArray(row) && Object.keys(row).length === 0)
  );
}

/** A surface as intake rated it, with `(off)` when the project turned it off: no reviewer runs for it. */
export function surfaceLabel(surface: string): string {
  return surfaceOff(surface) ? `${surface} (off)` : surface;
}

/** Folder for one job id under the factory jobs directory. */
export function jobDir(jobId: string): string {
  return join(JOBS, jobId);
}
