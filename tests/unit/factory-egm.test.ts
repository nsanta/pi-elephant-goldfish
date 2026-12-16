/**
 * Tests for the factory's EGM/spec-review helpers (factory/bin/lib/egm.ts):
 * config merging, report parsing/tallying, ledger counts, spec pass decisions,
 * static validation, and reviewer selection precedence.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EGM_DEFAULTS,
  egmAnyOn,
  egmConfig,
  egmThinking,
  egmThinkingProblems,
  isLevel,
  leanThinking,
  ledgerCounts,
  lensExcludeProblems,
  parseReport,
  passFiles,
  reauditDue,
  serious,
  specLeanProblems,
  specLeanThinking,
  specPassOff,
  specReauditOnProblems,
  specReview,
  specRisksProblems,
  tallyLine,
} from "../../factory/bin/lib/egm.ts";

const fullConfig = {
  egm: {
    spec: {
      enabled: true,
      mode: "full",
      reviewers: ["zoom_out", "comprehension"],
      standards: { zoom_out: "zoom-out-standard" },
      reaudit: true,
      reaudit_on: "major",
      risks: ["medium", "high"],
      lean: { reviewers: ["zoom_out"], thinking: "low" },
    },
    code_review: { low: [], medium: [], high: ["codebase_details"] },
    drift: { after_merge: false, issue_label: "factory:drift" },
    context: [],
    thinking: "high",
    lens_exclude: ["*.lock"],
  },
};

describe("egmConfig / egmAnyOn", () => {
  afterEach(() => {
    // nothing global to restore
  });

  it("merges a partial egm section over the defaults and returns {} when absent", () => {
    expect(egmConfig({})).toEqual({});
    const merged = egmConfig({ egm: { spec: { enabled: true } } });
    expect(merged.spec.enabled).toBe(true);
    expect(merged.spec.reviewers).toEqual(EGM_DEFAULTS.spec.reviewers);
    expect(merged.drift.issue_label).toBe("factory:drift");
  });

  it("is on when spec, code review or drift-after-merge is enabled", () => {
    expect(egmAnyOn({})).toBe(false);
    expect(egmAnyOn({ egm: { spec: { enabled: false } } })).toBe(false);
    expect(egmAnyOn({ egm: { spec: { enabled: true } } })).toBe(true);
    expect(egmAnyOn({ egm: { spec: { enabled: false }, code_review: { high: ["style"] } } })).toBe(
      true,
    );
    expect(egmAnyOn({ egm: { spec: { enabled: false }, drift: { after_merge: true } } })).toBe(
      true,
    );
  });
});

describe("report parsing and tallies", () => {
  it("parses reviewer headings, per-reviewer tallies and failed reviewers", () => {
    const report = [
      "## zoom_out (ok)",
      "Severity: Blocker",
      "- **Severity:** Nit",
      "",
      "## style (error)",
      "Severity: Major",
    ].join("\n");
    expect(parseReport(report)).toEqual({
      tally: { Blocker: 1, Major: 1, Nit: 1 },
      reviewers: [
        { reviewer: "zoom_out", status: "ok" },
        { reviewer: "style", status: "error" },
      ],
      failed: ["style"],
    });
    expect(parseReport("no headings here")).toBeNull();
  });

  it("formats the tally line and counts ledger states", () => {
    expect(tallyLine({ Blocker: 1, Major: 2, Nit: 0 })).toBe("1 Blocker, 2 Major, 0 Nit");
    const body = [
      "- APPLIED | Blocker | x",
      "- APPLIED | Nit | y",
      "- CONTESTED | Major | z",
      "- DECLINED | Nit | w",
      "not a ledger line",
    ].join("\n");
    const counts = ledgerCounts(body);
    expect(counts.APPLIED).toEqual({ Blocker: 1, Major: 0, Nit: 1 });
    expect(counts.CONTESTED).toEqual({ Blocker: 0, Major: 1, Nit: 0 });
    expect(counts.OPEN).toEqual({ Blocker: 0, Major: 0, Nit: 0 });
    expect(counts.DECLINED).toEqual({ Blocker: 0, Major: 0, Nit: 1 });
  });

  it("decides seriousness and re-audit eligibility", () => {
    expect(serious(null)).toBe(true);
    expect(serious({ Blocker: 0, Major: 1, Nit: 2 })).toBe(true);
    expect(serious({ Blocker: 0, Major: 0, Nit: 1 })).toBe(false);
    const majorOnly = { Blocker: 0, Major: 1, Nit: 0 };
    const blocker = { Blocker: 1, Major: 0, Nit: 0 };
    expect(reauditDue(majorOnly, "blocker")).toBe(false);
    expect(reauditDue(blocker, "blocker")).toBe(true);
    expect(reauditDue(majorOnly, "major")).toBe(true);
    expect(reauditDue(majorOnly, undefined)).toBe(true);
    expect(reauditDue(null, "blocker")).toBe(true);
  });

  it("lists spec pass files numerically and ignores non-pass files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "egm-egm-passes-"));
    try {
      const jobDir = path.join(dir, "001-demo");
      const egm = path.join(jobDir, "egm");
      mkdirSync(egm, { recursive: true });
      for (const name of [
        "spec-10.md",
        "spec-2.md",
        "spec-resolve.md",
        "spec-skipped.md",
        "notes.txt",
      ]) {
        writeFileSync(path.join(egm, name), "x");
      }
      expect(passFiles(dir, "001-demo")).toEqual([
        path.join(egm, "spec-2.md"),
        path.join(egm, "spec-10.md"),
      ]);
      expect(passFiles(dir, "missing")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spec configuration and review selection", () => {
  it("handles spec pass off conditions", () => {
    expect(specPassOff({}, {})).toMatch(/egm is off/);
    expect(
      specPassOff(
        { egm: { spec: { enabled: true, risks: ["high"] } } },
        { intake: { risk: "low" } },
      ),
    ).toMatch(/risks/);
    expect(specPassOff(fullConfig, { intake: { risk: "high" } })).toBeNull();
  });

  it("validates egm settings statically", () => {
    expect(specRisksProblems(fullConfig)).toEqual([]);
    expect(specRisksProblems({ egm: { spec: { risks: "high" } } })[0]).toMatch(/must be an array/);
    expect(specRisksProblems({ egm: { spec: { risks: ["extreme"] } } })[0]).toMatch(
      /only low, medium, high/,
    );
    expect(specReauditOnProblems({ egm: { spec: { reaudit_on: "nit" } } })[0]).toMatch(
      /isn't "blocker" or "major"/,
    );
    expect(lensExcludeProblems({ egm: { lens_exclude: [1] } })[0]).toMatch(/only strings/);
    expect(egmThinkingProblems({ egm: { thinking: "ultra" } })[0]).toMatch(
      /isn't a thinking level/,
    );
    expect(specLeanProblems({ egm: { spec: { mode: "tiny" } } })[0]).toMatch(
      /isn't "full" or "lean"/,
    );
    expect(specLeanProblems({ egm: { spec: { lean: { reviewers: [] } } } })[0]).toMatch(
      /non-empty array/,
    );
    expect(specLeanProblems({ egm: { spec: { lean: { thinking: "max" } } } })).toEqual([]);
    expect(isLevel("high")).toBe(true);
    expect(isLevel("bogus")).toBe(false);
  });

  it("resolves thinking levels with lean over full fallback", () => {
    expect(egmThinking(fullConfig)).toBe("high");
    expect(egmThinking({})).toBeNull();
    expect(specLeanThinking(fullConfig)).toBe("low");
    expect(specLeanThinking({ egm: { thinking: "medium" } })).toBeNull();
    expect(leanThinking(fullConfig)).toBe("low");
    expect(leanThinking({ egm: { thinking: "medium" } })).toBe("medium");
    expect(leanThinking({})).toBeNull();
  });

  it("picks the spec review mode by label, then intake, then config", () => {
    expect(
      specReview(fullConfig, { spec_review_label: "lean", intake: { spec_review: "full" } }),
    ).toEqual({
      mode: "lean",
      source: "label",
      reviewers: ["zoom_out"],
    });
    expect(specReview(fullConfig, { intake: { spec_review: "lean" } })).toEqual({
      mode: "lean",
      source: "intake",
      reviewers: ["zoom_out"],
    });
    expect(specReview(fullConfig, {})).toEqual({
      mode: "full",
      source: "config",
      reviewers: ["zoom_out", "comprehension"],
    });
    const leanDefault = {
      egm: { spec: { enabled: true, mode: "lean", lean: { reviewers: ["style"] } } },
    };
    expect(specReview(leanDefault, {})).toEqual({
      mode: "lean",
      source: "config",
      reviewers: ["style"],
    });
    const badLean = { egm: { spec: { enabled: true, mode: "lean", lean: { reviewers: [] } } } };
    expect(specReview(badLean, {})).toEqual({
      mode: "lean",
      source: "config",
      reviewers: ["zoom_out"],
    });
  });
});
