/**
 * Pure-function tests for `egm_goldfish`'s async mode (goldfish-async.ts) and
 * for the blocking call's summary, which comes from the same module.
 *
 * goldfish-async.ts imports only node builtins and the package's builtin-only
 * modules, so these cases run unconditionally (no host gate). The parameter
 * schema case registers the tool itself, whose module value-imports `typebox`
 * and the host's `withFileMutationQueue`: it is host-gated like bootstrap's.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hostResolved } from "../helpers/host.ts";
import type { ChildUsage } from "../../extensions/lib/child-events.ts";

import {
  type CompletionDeps,
  GOLDFISH_WAKE_CUSTOM_TYPE,
  HANDLE_PATTERN,
  type InFlightPass,
  type ReviewerOutcome,
  type WakeMessage,
  PassRegistry,
  buildAllFailedText,
  buildAsyncStartedResult,
  buildOneShotNotice,
  buildSummaryLines,
  buildWake,
  combineSignals,
  completePass,
  countOk,
  createGoldfishHandle,
  reserveReportPath,
  runsAsync,
  tallyOutcomes,
} from "../../extensions/lib/goldfish-async.ts";

const HANDLE = "gf-0123456789ab";
const REPORT = path.join("reports", "goldfish_review_report.md");

function outcome(overrides: Partial<ReviewerOutcome> & { reviewer: string }): ReviewerOutcome {
  return { status: "ok", stdout: "", ...overrides };
}

const TWO_OK_ONE_TIMEOUT: ReviewerOutcome[] = [
  outcome({
    reviewer: "zoom_out",
    stdout: "Severity: Blocker\nScope: a\nSeverity: Nit\nScope: b",
  }),
  outcome({ reviewer: "comprehension", stdout: "Severity: Major" }),
  outcome({
    reviewer: "style",
    status: "timeout",
    stdout: "",
    stderrTail: "pi: timed out\n",
  }),
];

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "egm-goldfish-async-"));
}

function makePass(reportPath = REPORT): InFlightPass {
  return { handle: HANDLE, reportPath, controller: new AbortController() };
}

/** Completion deps that record every call instead of touching disk or the session. */
function recordingDeps(options: {
  registry: PassRegistry;
  writeReport?: CompletionDeps["writeReport"];
  removePlaceholder?: CompletionDeps["removePlaceholder"];
  sendWake?: CompletionDeps["sendWake"];
}): CompletionDeps & { wakes: WakeMessage[] } {
  const wakes: WakeMessage[] = [];
  return {
    wakes,
    registry: options.registry,
    writeReport: options.writeReport ?? vi.fn(async () => {}),
    removePlaceholder: options.removePlaceholder ?? vi.fn(async () => {}),
    sendWake:
      options.sendWake ??
      (async (wake) => {
        wakes.push(wake);
      }),
  };
}

describe("async handle", () => {
  it("matches gf-<12 hex> and two handles differ", () => {
    const handle = createGoldfishHandle();
    expect(handle).toMatch(HANDLE_PATTERN);
    expect(createGoldfishHandle()).not.toBe(handle);
    expect(new Set(Array.from({ length: 200 }, () => createGoldfishHandle())).size).toBe(200);
  });
});

describe("async decision by session mode", () => {
  it("runs async only when requested in a tui or rpc session", () => {
    expect(runsAsync(true, "tui")).toBe(true);
    expect(runsAsync(true, "rpc")).toBe(true);
  });

  it("runs sync when requested in a one-shot print or json session", () => {
    expect(runsAsync(true, "print")).toBe(false);
    expect(runsAsync(true, "json")).toBe(false);
  });

  it("runs sync in every mode when async is not requested", () => {
    for (const mode of ["tui", "rpc", "print", "json"] as const) {
      expect(runsAsync(false, mode), mode).toBe(false);
    }
  });

  it("the one-shot notice names the mode and says the review ran synchronously", () => {
    expect(buildOneShotNotice("print")).toBe(
      "async: true was requested, but this session (mode: print) ends with the turn, so the review ran synchronously.",
    );
  });
});

describe("async immediate result", () => {
  it("carries the handle, the report path and every pending reviewer in content and details", () => {
    const result = buildAsyncStartedResult({
      handle: HANDLE,
      reportPath: REPORT,
      reviewers: ["zoom_out", "style", "zoom_out"],
    });
    expect(result.content).toEqual([{ type: "text", text: result.content[0].text }]);
    expect(result.content[0].text).toBe(
      [
        "Async Goldfish review started.",
        `Handle: ${HANDLE}.`,
        `Report will be written to ${REPORT}.`,
        "Reviewers (3, all pending): zoom_out, style, zoom_out.",
        "This call returns now; the session is notified with the result when the reviewers finish.",
      ].join("\n"),
    );
    expect(result.details).toEqual({
      async: true,
      handle: HANDLE,
      reportPath: REPORT,
      reviewers: [
        { reviewer: "zoom_out", status: "pending" },
        { reviewer: "style", status: "pending" },
        { reviewer: "zoom_out", status: "pending" },
      ],
    });
  });
});

describe("async report path reservation", () => {
  it("creates r.md, then r-2.md on the next reservation, and both files exist", async () => {
    const dir = tempDir();
    try {
      const target = path.join(dir, "r.md");
      const first = await reserveReportPath(target, HANDLE);
      const second = await reserveReportPath(target, HANDLE);
      expect(first).toBe(path.join(dir, "r.md"));
      expect(second).toBe(path.join(dir, "r-2.md"));
      expect(existsSync(first)).toBe(true);
      expect(existsSync(second)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a pre-existing r.md makes the reservation r-2.md (the blocking call's collision rule)", async () => {
    const dir = tempDir();
    try {
      writeFileSync(path.join(dir, "r.md"), "earlier report");
      const reserved = await reserveReportPath(path.join(dir, "r.md"), HANDLE);
      expect(reserved).toBe(path.join(dir, "r-2.md"));
      expect(readFileSync(path.join(dir, "r.md"), "utf8")).toBe("earlier report");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the placeholder starts with the report title and says the review is in progress with the handle", async () => {
    const dir = tempDir();
    try {
      const reserved = await reserveReportPath(path.join(dir, "r.md"), HANDLE);
      const lines = readFileSync(reserved, "utf8").split("\n");
      expect(lines[0]).toBe("# Goldfish Review Report");
      const status = lines.find((line) => line.startsWith("- Status:"));
      expect(status).toMatch(/in progress/);
      expect(status).toContain(HANDLE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("blocking summary (shared with the wake)", () => {
  it("pins the exact summary text and details.reviewers for 2 ok / 1 timeout", () => {
    const summary = buildSummaryLines(TWO_OK_ONE_TIMEOUT, REPORT);
    expect(summary.text).toBe(
      [
        `Findings written to ${REPORT}. Reviewers: 2 ok, 1 failed. Findings tally: 1 Blocker, 1 Major, 1 Nit.`,
        "Reviewer style: timeout — pi: timed out",
      ].join("\n"),
    );
    expect(summary.okCount).toBe(2);
    expect(summary.reviewers).toEqual([
      { reviewer: "zoom_out", status: "ok", blocker: 1, major: 0, nit: 1 },
      { reviewer: "comprehension", status: "ok", blocker: 0, major: 1, nit: 0 },
      { reviewer: "style", status: "timeout", blocker: 0, major: 0, nit: 0 },
    ]);
    expect(countOk(TWO_OK_ONE_TIMEOUT)).toBe(2);
  });

  it("a failed reviewer's detail falls back from error message to stderr tail to 'no stderr captured'", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({
        reviewer: "a",
        status: "error",
        errorMessage: "exited with code 1",
        stderrTail: "boom",
      }),
      outcome({ reviewer: "b", status: "error", stderrTail: "only stderr\nsecond line" }),
      outcome({ reviewer: "c", status: "error" }),
    ];
    const { text } = buildSummaryLines(outcomes, REPORT);
    const lines = text.split("\n");
    expect(lines[1]).toBe("Reviewer a: error — exited with code 1");
    expect(lines[2]).toBe("Reviewer b: error — only stderr second line");
    expect(lines[3]).toBe("Reviewer c: error — no stderr captured");
  });

  it("a retried reviewer gets the rate-limit note in the summary line and its failed line, and retried: true in details", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "ok", stdout: "Severity: Nit" }),
      outcome({
        reviewer: "b",
        status: "error",
        stderrTail: "429 Rate limit reached",
        errorMessage: "exited with code 1 (retried once after a rate limit; first attempt: 429)",
        retried: true,
      }),
    ];
    const summary = buildSummaryLines(outcomes, REPORT);
    const lines = summary.text.split("\n");
    expect(lines[1]).toBe("Retried once after a rate limit: b.");
    expect(lines[2]).toBe(
      "Reviewer b: error (retried once after a rate limit) — exited with code 1 (retried once after a rate limit; first attempt: 429)",
    );
    expect(summary.reviewers).toEqual([
      { reviewer: "a", status: "ok", blocker: 0, major: 0, nit: 1 },
      {
        reviewer: "b",
        status: "error",
        retried: true,
        blocker: 0,
        major: 0,
        nit: 0,
      },
    ]);
  });

  it("the all-failed text lists every reviewer with the 'no output' fallback", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout" }),
      outcome({ reviewer: "b", status: "error", stderrTail: "nope" }),
    ];
    expect(buildAllFailedText(outcomes)).toBe(
      "All 2 egm_goldfish reviewers failed.\na (timeout): no output\nb (error): nope",
    );
  });

  it("a retried reviewer's all-failed line names the rate-limit note after the status", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout", retried: true }),
      outcome({ reviewer: "b", status: "error", stderrTail: "nope" }),
    ];
    expect(buildAllFailedText(outcomes)).toBe(
      "All 2 egm_goldfish reviewers failed.\na (timeout, retried once after a rate limit): no output\nb (error): nope",
    );
  });

  it("the wake text is the handle line followed by the blocking text (summary and all-failed alike)", () => {
    const wake = buildWake(HANDLE, TWO_OK_ONE_TIMEOUT, REPORT);
    expect(wake.content).toBe(
      `Goldfish review ${HANDLE} finished.\n${buildSummaryLines(TWO_OK_ONE_TIMEOUT, REPORT).text}`,
    );
    const allFailed: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout" }),
      outcome({ reviewer: "b", status: "error", errorMessage: "exited with code 1" }),
    ];
    const failedWake = buildWake(HANDLE, allFailed, null);
    expect(failedWake.content).toBe(
      `Goldfish review ${HANDLE} finished.\n${buildAllFailedText(allFailed)}`,
    );
  });
});

describe("reviewer token usage in the shared shaping", () => {
  const USAGE: ChildUsage = {
    model: "zai/glm-5.4",
    calls: 50,
    input: 217000,
    cacheRead: 1760000,
    output: 86000,
    cost: 0.123457,
  };

  it("the blocking summary appends one Usage line per reviewer that recorded usage", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "zoom_out", stdout: "Severity: Major", usage: USAGE, seconds: 510 }),
      outcome({ reviewer: "style", status: "timeout", stderrTail: "pi: timed out\n" }),
    ];
    expect(buildSummaryLines(outcomes, REPORT).text).toBe(
      [
        `Findings written to ${REPORT}. Reviewers: 1 ok, 1 failed. Findings tally: 0 Blocker, 1 Major, 0 Nit.`,
        "Reviewer style: timeout — pi: timed out",
        "zoom_out (ok) — Usage: 50 calls, 217000 in, 1760000 cache, 86000 out, 510 s, model zai/glm-5.4, cost 0.123457",
      ].join("\n"),
    );
  });

  it("details.reviewers carry the usage fields next to the tallies", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "zoom_out", usage: USAGE, seconds: 510 }),
      outcome({ reviewer: "style" }),
    ];
    expect(tallyOutcomes(outcomes)).toEqual([
      {
        reviewer: "zoom_out",
        status: "ok",
        blocker: 0,
        major: 0,
        nit: 0,
        model: "zai/glm-5.4",
        calls: 50,
        input: 217000,
        cacheRead: 1760000,
        output: 86000,
        cost: 0.123457,
        seconds: 510,
      },
      { reviewer: "style", status: "ok", blocker: 0, major: 0, nit: 0 },
    ]);
  });

  it("the all-failed text lists the tails and then one Usage line per reviewer", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout", usage: USAGE, seconds: 91 }),
      outcome({ reviewer: "b", status: "error", errorMessage: "exited with code 1" }),
    ];
    expect(buildAllFailedText(outcomes)).toBe(
      [
        "All 2 egm_goldfish reviewers failed.",
        "a (timeout): no output",
        "b (error): exited with code 1",
        "a (timeout) — Usage: 50 calls, 217000 in, 1760000 cache, 86000 out, 91 s, model zai/glm-5.4, cost 0.123457",
      ].join("\n"),
    );
  });

  it("the wake carries the same usage lines and details as the blocking call", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "zoom_out", usage: USAGE, seconds: 510 }),
    ];
    const wake = buildWake(HANDLE, outcomes, REPORT);
    expect(wake.content).toBe(
      `Goldfish review ${HANDLE} finished.\n${buildSummaryLines(outcomes, REPORT).text}`,
    );
    expect(wake.content.split("\n")).toContainEqual(
      "zoom_out (ok) — Usage: 50 calls, 217000 in, 1760000 cache, 86000 out, 510 s, model zai/glm-5.4, cost 0.123457",
    );
    expect(wake.details.reviewers[0]).toMatchObject({
      reviewer: "zoom_out",
      model: "zai/glm-5.4",
      calls: 50,
      seconds: 510,
    });
  });
});

describe("wake message", () => {
  it("success: custom type, display, the summary line and the per-reviewer tallies in details", () => {
    const outcomes = TWO_OK_ONE_TIMEOUT.slice(0, 2);
    const wake = buildWake(HANDLE, outcomes, REPORT);
    expect(wake.customType).toBe(GOLDFISH_WAKE_CUSTOM_TYPE);
    expect(wake.customType).toBe("egm_goldfish_result");
    expect(wake.display).toBe(true);
    expect(wake.content).toBe(
      `Goldfish review ${HANDLE} finished.\nFindings written to ${REPORT}. Reviewers: 2 ok, 0 failed. Findings tally: 1 Blocker, 1 Major, 1 Nit.`,
    );
    expect(wake.details).toEqual({
      handle: HANDLE,
      reportPath: REPORT,
      reviewers: [
        { reviewer: "zoom_out", status: "ok", blocker: 1, major: 0, nit: 1 },
        { reviewer: "comprehension", status: "ok", blocker: 0, major: 1, nit: 0 },
      ],
    });
  });

  it("partial failure (2 ok, 1 timeout) carries the failed reviewer's line", () => {
    const wake = buildWake(HANDLE, TWO_OK_ONE_TIMEOUT, REPORT);
    expect(wake.content).toContain("Reviewers: 2 ok, 1 failed.");
    expect(wake.content.split("\n")).toContainEqual(
      expect.stringMatching(/^Reviewer style: timeout — .+/),
    );
    expect(wake.details.reportPath).toBe(REPORT);
    expect(wake.details.reviewers.map((r) => r.status)).toEqual(["ok", "ok", "timeout"]);
  });

  it("all failed: the blocking error text and reportPath null", () => {
    const outcomes: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout" }),
      outcome({ reviewer: "b", status: "error", errorMessage: "exited with code 2" }),
    ];
    const wake = buildWake(HANDLE, outcomes, null);
    expect(wake.content).toContain("All 2 egm_goldfish reviewers failed.");
    expect(wake.content.split("\n")[0]).toBe(`Goldfish review ${HANDLE} finished.`);
    expect(wake.details.reportPath).toBeNull();
    expect(wake.details.handle).toBe(HANDLE);
  });
});

describe("combined pass signal", () => {
  it("with the launching turn's signal undefined it does not throw and aborts with the pass controller", () => {
    const controller = new AbortController();
    const combined = combineSignals(undefined, controller);
    expect(combined.aborted).toBe(false);
    controller.abort();
    expect(combined.aborted).toBe(true);
  });

  it("aborts when either the turn's signal or the pass's controller aborts", () => {
    const turn = new AbortController();
    const pass = new AbortController();
    expect(combineSignals(turn.signal, pass).aborted).toBe(false);
    pass.abort();
    expect(combineSignals(turn.signal, pass).aborted).toBe(true);
    expect(combineSignals(turn.signal, new AbortController()).aborted).toBe(false);
    turn.abort();
    expect(combineSignals(turn.signal, new AbortController()).aborted).toBe(true);
  });
});

describe("async pass registry", () => {
  it("tracks passes by handle and abortAll aborts every controller and empties it", () => {
    const registry = new PassRegistry();
    const pass = makePass();
    const other = makePass("other.md");
    other.handle = "gf-ba9876543210";
    registry.add(pass);
    registry.add(other);
    expect(registry.has(HANDLE)).toBe(true);

    registry.abortAll();
    expect(pass.controller.signal.aborted).toBe(true);
    expect(other.controller.signal.aborted).toBe(true);
    expect(registry.has(HANDLE)).toBe(false);
    expect(registry.remove(HANDLE)).toBe(false);

    // No shut-down state outlives the event: a later pass registers normally.
    const later = makePass();
    registry.add(later);
    expect(registry.has(HANDLE)).toBe(true);
    expect(later.controller.signal.aborted).toBe(false);
  });
});

describe("async completion (registry + wake)", () => {
  it("a registered pass writes the report, leaves the registry and sends exactly one wake", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const writeReport = vi.fn(async () => {});
    const deps = recordingDeps({ registry, writeReport });

    await completePass(pass, TWO_OK_ONE_TIMEOUT, deps);

    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(writeReport).toHaveBeenCalledWith(REPORT);
    expect(deps.wakes).toHaveLength(1);
    expect(deps.wakes[0]).toEqual(buildWake(HANDLE, TWO_OK_ONE_TIMEOUT, REPORT));
    expect(registry.has(HANDLE)).toBe(false);
  });

  it("a pass removed from the registry before completion sends no wake", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const deps = recordingDeps({ registry });

    registry.abortAll();
    await completePass(pass, TWO_OK_ONE_TIMEOUT, deps);

    expect(deps.wakes).toHaveLength(0);
    expect(deps.writeReport).not.toHaveBeenCalled();
    expect(deps.removePlaceholder).not.toHaveBeenCalled();
  });

  it("a send that throws is swallowed and the pass is removed", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const sendWake = vi.fn(() => {
      throw new Error("extension torn down");
    });
    const deps = recordingDeps({ registry, sendWake });

    await expect(completePass(pass, TWO_OK_ONE_TIMEOUT, deps)).resolves.toBeUndefined();

    expect(sendWake).toHaveBeenCalledTimes(1);
    expect(registry.has(HANDLE)).toBe(false);
  });

  it("a send that rejects is swallowed and the pass is removed", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const sendWake = vi.fn(async () => Promise.reject(new Error("session gone")));
    const deps = recordingDeps({ registry, sendWake });

    await expect(completePass(pass, TWO_OK_ONE_TIMEOUT, deps)).resolves.toBeUndefined();

    expect(sendWake).toHaveBeenCalledTimes(1);
    expect(registry.has(HANDLE)).toBe(false);
  });

  it("a rejected report write still sends exactly one wake saying the report could not be written, with reportPath null", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const writeReport = vi.fn(async () => {
      throw new Error("EACCES: permission denied");
    });
    const deps = recordingDeps({ registry, writeReport });

    await expect(completePass(pass, TWO_OK_ONE_TIMEOUT, deps)).resolves.toBeUndefined();

    expect(deps.wakes).toHaveLength(1);
    const wake = deps.wakes[0];
    expect(wake.content).toContain("Report could not be written: EACCES: permission denied.");
    expect(wake.content).toContain(
      "Reviewers: 2 ok, 1 failed. Findings tally: 1 Blocker, 1 Major, 1 Nit.",
    );
    expect(wake.content.split("\n")[0]).toBe(`Goldfish review ${HANDLE} finished.`);
    expect(wake.details.reportPath).toBeNull();
    expect(wake.details.reviewers).toHaveLength(3);
    expect(registry.has(HANDLE)).toBe(false);
  });

  it("a failed placeholder removal on all-failed also wakes once with the write-failure text", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const allFailed: ReviewerOutcome[] = [outcome({ reviewer: "a", status: "timeout" })];
    const deps = recordingDeps({
      registry,
      removePlaceholder: async () => {
        throw new Error("ENOENT: no such file");
      },
    });

    await completePass(pass, allFailed, deps);

    expect(deps.wakes).toHaveLength(1);
    expect(deps.wakes[0].content).toContain("Report could not be written: ENOENT: no such file.");
    expect(deps.wakes[0].details.reportPath).toBeNull();
    expect(deps.writeReport).not.toHaveBeenCalled();
  });

  it("when every reviewer failed the placeholder is removed, no report is written, and the wake is the all-failed text", async () => {
    const registry = new PassRegistry();
    const pass = makePass();
    registry.add(pass);
    const allFailed: ReviewerOutcome[] = [
      outcome({ reviewer: "a", status: "timeout" }),
      outcome({ reviewer: "b", status: "error", errorMessage: "exited with code 1" }),
    ];
    const writeReport = vi.fn(async () => {});
    const removePlaceholder = vi.fn(async () => {});
    const deps = recordingDeps({ registry, writeReport, removePlaceholder });

    await completePass(pass, allFailed, deps);

    expect(removePlaceholder).toHaveBeenCalledWith(REPORT);
    expect(writeReport).not.toHaveBeenCalled();
    expect(deps.wakes).toHaveLength(1);
    expect(deps.wakes[0]).toEqual(buildWake(HANDLE, allFailed, null));
    expect(registry.has(HANDLE)).toBe(false);
  });
});

describe.skipIf(!hostResolved)("egm_goldfish tool parameter schema (host-gated)", () => {
  it("declares the optional boolean argument as optional with default false", async () => {
    const { registerGoldfishTool } = await import("../../extensions/lib/goldfish.ts");
    type ToolDefinition = {
      name: string;
      parameters: { properties: Record<string, Record<string, unknown>>; required?: string[] };
      description: string;
    };
    const tools: ToolDefinition[] = [];
    const standIn = {
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      on: () => () => {},
    };
    registerGoldfishTool(standIn as unknown as Parameters<typeof registerGoldfishTool>[0]);

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("egm_goldfish");
    const schema = tools[0].parameters;
    expect(schema.properties.async).toMatchObject({ type: "boolean", default: false });
    expect(schema.required ?? []).not.toContain("async");
    expect(schema.required ?? []).toContain("reviewers");
    expect(tools[0].description).toMatch(/`async: true`/);
  });
});
