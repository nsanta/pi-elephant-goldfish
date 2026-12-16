/**
 * Pure prompt and severity-tally helpers for `egm_goldfish`. Host-free
 * (node-builtins-free), so they can be unit-tested without the Pi runtime.
 * Report and async shaping live in `goldfish-review.ts` and `goldfish-async.ts`.
 */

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
  const pattern =
    /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?[ \t]*severity:[ \t]*(?:\*\*)?[ \t]*(blocker|major|nit)\b/gim;
  for (const match of text.matchAll(pattern)) {
    const level = match[1]?.toLowerCase();
    if (level === "blocker" || level === "major" || level === "nit") {
      tally[level] += 1;
    }
  }
  return tally;
}
