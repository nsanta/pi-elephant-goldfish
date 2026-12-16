/**
 * Pure tests for the Goldfish prompt and severity-tally helpers
 * (extensions/lib/goldfish-report.ts) — no Pi host runtime needed.
 */
import { describe, expect, it } from "vitest";
import { buildChildPrompt, tallySeverities } from "../../extensions/lib/goldfish-report.ts";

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
    expect(prompt).toContain(
      "Baseline reading list (read these before judging): /ws/AGENTS.md, /ws/README.md",
    );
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
