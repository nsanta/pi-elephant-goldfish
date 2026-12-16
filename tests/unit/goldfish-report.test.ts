/**
 * Pure tests for the Goldfish prompt, severity tally, and report builders
 * (extensions/lib/goldfish-report.ts) — no Pi host runtime needed.
 */
import { describe, expect, it } from "vitest";
import {
  buildChildPrompt,
  buildReport,
  singleLine,
  tallySeverities,
} from "../../extensions/lib/goldfish-report.ts";

describe("buildChildPrompt", () => {
  const base = {
    personaPath: "/pkg/agents/zoom_out.md",
    mode: "review" as const,
    targetFile: "/ws/docs/design.md",
  };

  it("includes persona, target, range, semantic target, context and the output format", () => {
    const prompt = buildChildPrompt({
      ...base,
      standardPath: "/pkg/standards/zoom-out-standard.md",
      range: "10-40",
      semanticTarget: "the error handling",
      goldfishContext: ["/ws/AGENTS.md", "/ws/README.md"],
    });
    expect(prompt).toContain("/pkg/agents/zoom_out.md");
    expect(prompt).toContain("/pkg/standards/zoom-out-standard.md");
    expect(prompt).toContain("Mode: review.");
    expect(prompt).toContain("Target document: /ws/docs/design.md [range: 10-40]");
    expect(prompt).toContain("[semantic target: the error handling]");
    expect(prompt).toContain("Baseline reading list (read these before judging): /ws/AGENTS.md, /ws/README.md");
    expect(prompt).toContain("Severity: Blocker|Major|Nit");
    expect(prompt).toContain("No findings.");
  });

  it("omits optional sections and defaults the range to full file", () => {
    const prompt = buildChildPrompt(base);
    expect(prompt).not.toContain("evaluation standard");
    expect(prompt).not.toContain("Baseline reading list");
    expect(prompt).not.toContain("semantic target");
    expect(prompt).toContain("[range: full file]");
    expect(prompt).toContain("per your persona and report findings");
    expect(prompt).not.toContain("persona and standard");
  });
});

describe("tallySeverities", () => {
  it("counts Severity markers in plain, list, and bold markdown forms", () => {
    const text = [
      "Severity: Blocker",
      "- Severity: Major",
      "  * **Severity:** Nit",
      "severity: BLOCKER",
      "Severity: Blockerish",
      "not a severity: Major",
    ].join("\n");
    expect(tallySeverities(text)).toEqual({ blocker: 2, major: 1, nit: 1 });
  });

  it("returns zeroes when no findings are present", () => {
    expect(tallySeverities("No findings.")).toEqual({ blocker: 0, major: 0, nit: 0 });
  });
});

describe("buildReport", () => {
  it("renders metadata, reviewer statuses, findings, stderr tails and errors", () => {
    const report = buildReport({
      targetFile: "/ws/design.md",
      range: "1-20",
      mode: "review",
      semanticTarget: "the replay section",
      outcomes: [
        {
          reviewer: { canonicalName: "zoom_out" },
          standard: { canonicalName: "zoom-out-standard" },
          status: "ok",
          stdout: "Severity: Major\nDescription: gap\n",
        },
        {
          reviewer: { canonicalName: "style" },
          status: "error",
          stdout: "",
          stderrTail: "provider exploded",
          errorMessage: "exited with code 1",
        },
      ],
    });
    expect(report).toContain("# Goldfish Review Report");
    expect(report).toContain("- Target: /ws/design.md");
    expect(report).toContain("- Range: 1-20");
    expect(report).toContain("- Semantic target: the replay section");
    expect(report).toContain("  - zoom_out (ok) (standard: zoom-out-standard)");
    expect(report).toContain("  - style (error)");
    expect(report).toContain("## zoom_out (ok)");
    expect(report).toContain("## style (error)");
    expect(report).toContain("(no output)");
    expect(report).toContain("(stderr tail)\nprovider exploded");
    expect(report).toContain("(error: exited with code 1)");
  });

  it("defaults the range to full file and omits empty stderr/error blocks for ok outcomes", () => {
    const report = buildReport({
      targetFile: "doc.md",
      mode: "brainstorm",
      outcomes: [
        { reviewer: { canonicalName: "comprehension" }, status: "ok", stdout: "No findings." },
      ],
    });
    expect(report).toContain("- Range: full file");
    expect(report).not.toContain("(stderr tail)");
    expect(report).not.toContain("(error:");
  });
});

describe("singleLine", () => {
  it("collapses whitespace and handles undefined", () => {
    expect(singleLine(" a\n\tb  c ")).toBe("a b c");
    expect(singleLine(undefined)).toBe("");
  });
});
