/**
 * Pure prompt, severity-tally and report-building helpers for `egm_goldfish`.
 * Node-builtins-free, so they can be unit-tested without the Pi host runtime.
 */

export type ReviewerStatus = "ok" | "timeout" | "error";

export interface ReportOutcome {
  reviewer: { canonicalName: string };
  standard?: { canonicalName: string };
  status: ReviewerStatus;
  stdout: string;
  stderrTail?: string;
  errorMessage?: string;
}

export interface BuildChildPromptOptions {
  personaPath: string;
  standardPath?: string;
  mode: "review" | "brainstorm";
  targetFile: string;
  range?: string;
  semanticTarget?: string;
  goldfishContext?: string[];
}

/** Prompt for one zero-context Goldfish reviewer child. */
export function buildChildPrompt(options: BuildChildPromptOptions): string {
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

/** Deterministic severity tally: count `Severity: <level>` markers in one report. */
export function tallySeverities(text: string): { blocker: number; major: number; nit: number } {
  const tally = { blocker: 0, major: 0, nit: 0 };
  const pattern = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?[ \t]*severity:[ \t]*(?:\*\*)?[ \t]*(blocker|major|nit)\b/gim;
  for (const match of text.matchAll(pattern)) {
    const level = match[1]?.toLowerCase();
    if (level === "blocker" || level === "major" || level === "nit") {
      tally[level] += 1;
    }
  }
  return tally;
}

/** Consolidated markdown report for the reviewer outcomes of one pass. */
export function buildReport(options: {
  targetFile: string;
  range?: string;
  mode: string;
  semanticTarget?: string;
  outcomes: readonly ReportOutcome[];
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

/** Collapse whitespace to one line for summary/error text. */
export function singleLine(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}
