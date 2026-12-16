/**
 * EGM/design-review bookkeeping helpers for the factory: config resolution,
 * reviewer report parsing/tallying, spec pass lifecycle decisions, and the
 * static validation helpers. Node builtins only; config is passed in.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LEVELS } from "./models.ts";
import { repr } from "./text.ts";

/** The risk tiers intake rates a job at; each has its own code reviewer setting. */
export const TIERS = ["low", "medium", "high"];

export const EGM_DEFAULTS = {
  spec: {
    enabled: true,
    reviewers: ["zoom_out", "codebase_details", "comprehension"],
    standards: { zoom_out: "zoom-out-standard" },
    reaudit: true,
    mode: "full",
    lean: { reviewers: ["zoom_out"] },
  },
  code_review: { low: [], medium: [], high: [] },
  drift: { after_merge: false, issue_label: "factory:drift" },
  context: [] as string[],
};
// EGM's own severity line (goldfish.ts:267) and its per-reviewer heading (buildReport).
export const SEVERITY =
  /^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?[ \t]*severity:[ \t]*(?:\*\*)?[ \t]*(blocker|major|nit)\b/gim;
export const REVIEWER_HEADING = /^## (\S+) \((ok|timeout|error)\)[ \t]*$/gm;
export const PASS_FILE = /^spec-(\d+)\.md$/;
export const LEDGER_LINE = /^- (APPLIED|CONTESTED|OPEN|DECLINED) \| (Blocker|Major|Nit) \|/gm;
export const MARKER_LINE = /^EGM artifact directory:[ \t]*\S/gim;

/** The `egm` section over EGM_DEFAULTS; {} when the section is absent. */
export function egmConfig(config: Record<string, any>): Record<string, any> {
  const section = config.egm;
  if (section === null || typeof section !== "object" || Array.isArray(section)) return {};
  const out: Record<string, any> = structuredClone(EGM_DEFAULTS);
  for (const [key, value] of Object.entries(section)) {
    out[key] =
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      out[key] !== null &&
      typeof out[key] === "object" &&
      !Array.isArray(out[key])
        ? { ...out[key], ...value }
        : value;
  }
  return out;
}

/** True when any EGM feature is switched on: the install then needs the marker line. */
export function egmAnyOn(config: Record<string, any>): boolean {
  const egm = egmConfig(config);
  return (
    Object.keys(egm).length > 0 &&
    Boolean(
      egm.spec.enabled ||
      Object.values(egm.code_review).some((v: any) => v && v.length) ||
      egm.drift.after_merge,
    )
  );
}

/** Goldfish spec passes so far: `egm/spec-<n>.md` with an all-digit n, sorted.
 * `spec-resolve.md` and `spec-skipped.md` are not passes. */
export function passFiles(jobsDir: string, jobId: string): string[] {
  const folder = join(jobsDir, jobId, "egm");
  const found: Array<[number, string]> = [];
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      const m = PASS_FILE.exec(name);
      if (m) found.push([Number(m[1]), join(folder, name)]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, p]) => p);
}

/** Tally, reviewer statuses and failed reviewers of a report in EGM's
 * buildReport shape; null when no `## <reviewer> (<status>)` heading is found. */
export function parseReport(text: string): {
  tally: Record<string, number>;
  reviewers: Array<{ reviewer: string; status: string }>;
  failed: string[];
} | null {
  const headings = [...text.matchAll(REVIEWER_HEADING)];
  if (!headings.length) return null;
  const tally: Record<string, number> = { Blocker: 0, Major: 0, Nit: 0 };
  const reviewerList: Array<{ reviewer: string; status: string }> = [];
  headings.forEach((m, i) => {
    const end = i + 1 < headings.length ? headings[i + 1].index! : text.length;
    for (const sev of text
      .slice(m.index! + m[0].length, end)
      .matchAll(new RegExp(SEVERITY.source, "gim"))) {
      tally[sev[1].charAt(0).toUpperCase() + sev[1].slice(1).toLowerCase()] += 1;
    }
    reviewerList.push({ reviewer: m[1], status: m[2] });
  });
  return {
    tally,
    reviewers: reviewerList,
    failed: reviewerList.filter((r) => r.status !== "ok").map((r) => r.reviewer),
  };
}

export function tallyLine(tally: Record<string, number>): string {
  return `${tally.Blocker} Blocker, ${tally.Major} Major, ${tally.Nit} Nit`;
}

/** Findings per state and severity in the `## Ledger` of spec-resolve.md. */
export function ledgerCounts(body: string): Record<string, Record<string, number>> {
  const counts: Record<string, Record<string, number>> = {};
  for (const s of ["APPLIED", "CONTESTED", "OPEN", "DECLINED"])
    counts[s] = { Blocker: 0, Major: 0, Nit: 0 };
  for (const m of body.matchAll(LEDGER_LINE)) counts[m[1]][m[2]] += 1;
  return counts;
}

/** A Blocker or a Major. An unparsed pass (tally null) counts as serious:
 * re-audit rather than skip what may be hidden in it. */
export function serious(tally: Record<string, number> | null): boolean {
  return tally === null || Boolean(tally.Blocker || tally.Major);
}

/** Whether pass 1 has the finding that buys the one re-audit under `egm.spec.reaudit_on`, the least
 * such finding: a Blocker only with `"blocker"`; a Blocker or a Major with `"major"`, when the key
 * is absent and with any other value (the reading that never silently skips a re-audit; `job check`
 * names the bad value). An unparsed pass is due under every value. */
export function reauditDue(tally: Record<string, number> | null, reauditOn: unknown): boolean {
  return reauditOn === "blocker" ? tally === null || Boolean(tally.Blocker) : serious(tally);
}

/** Why the Goldfish spec pass is off for this job, or null when it runs: the one rule `job sync`
 * and `job egm plan spec` apply, so they can never disagree. `egm.spec.enabled` false turns it off
 * for every job; an `egm.spec.risks` array turns it off for a job whose intake risk is not one of
 * its items (a job with no intake.md yet has no risk, so it is in no list). A `risks` that isn't
 * an array counts as absent, every job as before: `job check` refuses the value, and a typo must
 * never silently drop a review. */
export function specPassOff(config: Record<string, any>, job: Record<string, any>): string | null {
  const cfg = egmConfig(config).spec ?? {};
  if (!cfg.enabled) return "egm is off (config.json has no egm.spec.enabled)";
  const risks = cfg.risks;
  const risk = (job.intake ?? {}).risk;
  if (Array.isArray(risks) && !risks.includes(risk))
    return `egm is off (config.json egm.spec.risks leaves out ${risk})`;
  return null;
}

/** The static check of `egm.spec.risks`, whenever the key is present whatever `enabled` says: one
 * problem when it isn't an array, one listing its bad items. Read from the config directly, so an
 * `egm` or `egm.spec` that is null or not an object is skipped here, never thrown on. */
export function specRisksProblems(config: Record<string, any>): string[] {
  const egm = config.egm;
  const spec =
    egm !== null && typeof egm === "object" && !Array.isArray(egm) ? egm.spec : undefined;
  if (spec === null || typeof spec !== "object" || !("risks" in spec)) return [];
  const risks = spec.risks;
  if (!Array.isArray(risks))
    return [
      "config.json egm.spec.risks must be an array of risk tiers (one of: low, medium, high)",
    ];
  const bad = risks.filter((r) => !TIERS.includes(r));
  return bad.length
    ? [`config.json egm.spec.risks has ${bad.map(repr).join(", ")}: only ${TIERS.join(", ")}`]
    : [];
}

/** The static check of `egm.spec.reaudit_on`, whenever the key is present whatever `enabled` says: one
 * problem when it isn't `"blocker"` or `"major"`. Read from the config directly, so an `egm` or
 * `egm.spec` that is null or not an object is skipped here, never thrown on. */
export function specReauditOnProblems(config: Record<string, any>): string[] {
  const egm = config.egm;
  const spec =
    egm !== null && typeof egm === "object" && !Array.isArray(egm) ? egm.spec : undefined;
  if (spec === null || typeof spec !== "object" || !("reaudit_on" in spec)) return [];
  const on = spec.reaudit_on;
  return on === "blocker" || on === "major"
    ? []
    : [`config.json egm.spec.reaudit_on: ${repr(on)} isn't "blocker" or "major"`];
}

/** The static check of `egm.lens_exclude`, whenever the key is present: one problem when it isn't an
 * array, one listing its bad items. Read from the config directly, as specRisksProblems() is. */
export function lensExcludeProblems(config: Record<string, any>): string[] {
  const egm = config.egm;
  if (egm === null || typeof egm !== "object" || Array.isArray(egm) || !("lens_exclude" in egm))
    return [];
  const globs = egm.lens_exclude;
  if (!Array.isArray(globs)) return ["config.json egm.lens_exclude must be an array of globs"];
  const bad = globs.filter((g) => typeof g !== "string");
  return bad.length
    ? [`config.json egm.lens_exclude has ${bad.map(repr).join(", ")}: only strings`]
    : [];
}

/** The thinking level the Goldfish reviewers are asked for: `egm.thinking` when it is one of
 * LEVELS, null when the key is absent or names no level (the reviewers then inherit the
 * orchestrator's). The one reading `job egm plan` and `job check` share. Read from the config
 * directly, so an `egm` section that is null or not an object is skipped, never thrown on. */
export function isLevel(value: unknown): value is string {
  return LEVELS.includes(value as string);
}

export function egmThinking(config: Record<string, any>): string | null {
  const egm = config.egm;
  const thinking =
    egm !== null && typeof egm === "object" && !Array.isArray(egm) ? egm.thinking : undefined;
  return isLevel(thinking) ? thinking : null;
}

/** The static check of `egm.thinking`, whenever the key is present: one problem when it isn't a
 * level, whatever its type (`null` included); the plan treats such a value as absent. */
export function egmThinkingProblems(config: Record<string, any>): string[] {
  const egm = config.egm;
  if (
    egm === null ||
    typeof egm !== "object" ||
    Array.isArray(egm) ||
    !("thinking" in egm) ||
    egmThinking(config) !== null
  )
    return [];
  return [
    `config.json egm.thinking: ${repr(egm.thinking)} isn't a thinking level (one of: ${LEVELS.join(", ")})`,
  ];
}

/** The static check of `egm.spec.mode` and `egm.spec.lean`, whenever each is present whatever `enabled`
 * says: the mode is `"full"` or `"lean"`; `lean` is an object whose `reviewers`, when present, is a
 * non-empty array of strings and whose `thinking`, when present, is a level. Read from the config
 * directly, as specRisksProblems() is. */
export function specLeanProblems(config: Record<string, any>): string[] {
  const egm = config.egm;
  const spec =
    egm !== null && typeof egm === "object" && !Array.isArray(egm) ? egm.spec : undefined;
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) return [];
  const problems: string[] = [];
  if ("mode" in spec && spec.mode !== "full" && spec.mode !== "lean")
    problems.push(`config.json egm.spec.mode: ${repr(spec.mode)} isn't "full" or "lean"`);
  if (!("lean" in spec)) return problems;
  const lean = spec.lean;
  if (lean === null || typeof lean !== "object" || Array.isArray(lean))
    return [
      ...problems,
      "config.json egm.spec.lean must be an object (reviewers, an optional thinking level)",
    ];
  if ("reviewers" in lean) {
    const reviewers = lean.reviewers;
    if (!Array.isArray(reviewers) || !reviewers.length)
      problems.push("config.json egm.spec.lean.reviewers must be a non-empty array of strings");
    else if (reviewers.some((r) => typeof r !== "string"))
      problems.push(
        `config.json egm.spec.lean.reviewers has ${reviewers
          .filter((r) => typeof r !== "string")
          .map(repr)
          .join(", ")}: only strings`,
      );
  }
  if ("thinking" in lean && !isLevel(lean.thinking))
    problems.push(
      `config.json egm.spec.lean.thinking: ${repr(lean.thinking)} isn't a thinking level (one of: ${LEVELS.join(", ")})`,
    );
  return problems;
}

/** The shape of the spec Goldfish pass a job runs: the mode, where it comes from and the reviewers
 * it runs. One rule, the one the docs restate: the label `job create` recorded (`spec_review_label`)
 * beats intake's `SPEC REVIEW` line, which beats `egm.spec.mode` (else `full`). A value `job check`
 * would refuse reads as its default, never a failure: a mode that isn't `"lean"` runs the full pass;
 * `egm.spec.lean` that isn't an object, or whose `reviewers` isn't a non-empty array of strings, runs
 * `EGM_DEFAULTS` (one `zoom_out`). Whether the pass runs at all is specPassOff, applied after this;
 * `job sync`, `job show` and the plan builder all read this one function. */
export function specReview(
  config: Record<string, any>,
  job: Record<string, any>,
): { mode: "full" | "lean"; source: "label" | "intake" | "config"; reviewers: string[] } {
  const cfg = egmConfig(config).spec ?? {};
  const label = job.spec_review_label,
    intake = (job.intake ?? {}).spec_review;
  let mode: "full" | "lean", source: "label" | "intake" | "config";
  if (label === "lean" || label === "full") [mode, source] = [label, "label"];
  else if (intake === "lean" || intake === "full") [mode, source] = [intake, "intake"];
  else [mode, source] = [cfg.mode === "lean" ? "lean" : "full", "config"];
  if (mode === "full") return { mode, source, reviewers: cfg.reviewers };
  const lean = cfg.lean;
  const reviewers =
    lean !== null &&
    typeof lean === "object" &&
    !Array.isArray(lean) &&
    Array.isArray(lean.reviewers) &&
    lean.reviewers.length &&
    lean.reviewers.every((r: unknown) => typeof r === "string")
      ? lean.reviewers
      : EGM_DEFAULTS.spec.lean.reviewers;
  return { mode, source, reviewers };
}

/** `egm.spec.lean.thinking` when it is a level, null when absent or not one: the lean pass's own level. */
export function specLeanThinking(config: Record<string, any>): string | null {
  const lean = (egmConfig(config).spec ?? {}).lean;
  return lean !== null && typeof lean === "object" && !Array.isArray(lean) && isLevel(lean.thinking)
    ? lean.thinking
    : null;
}

/** The thinking level a lean pass asks its reviewers for: its own when it is a level, else the full
 * pass's (egmThinking). Null means the plan carries no `thinking`. */
export function leanThinking(config: Record<string, any>): string | null {
  return specLeanThinking(config) ?? egmThinking(config);
}

/** The file-derived half of job['egm']: the spec sub-step and the review
 * lens tallies. Script-written keys (review_personas, drift) are left alone. */
