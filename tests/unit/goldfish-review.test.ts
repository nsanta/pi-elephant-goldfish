/**
 * Offline tests for goldfish-review.ts: rate-limit detection, the two-phase
 * reviewer batch (fake runner, recording wait), the report, the tool-result
 * text and the all-failed message, plus the retry backoff knob.
 *
 * The module imports only node builtins, so nothing here is host-gated.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getGoldfishRetryBackoffMs } from "../../extensions/lib/artifact-dir.ts";
import {
  buildAllFailedMessage,
  buildGoldfishReport,
  buildToolResultText,
  isRateLimited,
  runReviewerBatch,
  singleLine,
  type GoldfishChildResult,
  type ReviewerOutcome,
} from "../../extensions/lib/goldfish-review.ts";

const RATE_LIMIT_STDERR = '429: {"code":"1302","message":"Rate limit reached for requests"}';

function child(
  partial: Partial<GoldfishChildResult> & { status: GoldfishChildResult["status"] },
): GoldfishChildResult {
  return { stdout: "", stderr: "", ...partial };
}

const ok = (stdout = "No findings.") => child({ status: "ok", stdout });

function rateLimited(stderr = RATE_LIMIT_STDERR): GoldfishChildResult {
  return child({
    status: "error",
    stderr,
    stderrTail: stderr.slice(-500),
    exitCode: 1,
    errorMessage: "exited with code 1",
  });
}

// ---------------------------------------------------------------------------
// Rate-limit detection
// ---------------------------------------------------------------------------

describe("isRateLimited: provider rate limit detection", () => {
  it("matches `429 Rate limit reached`", () => {
    expect(isRateLimited(rateLimited("429 Rate limit reached"))).toBe(true);
  });

  it('matches the observed shape `429: {"code":"1302",...}` (both shapes at once)', () => {
    expect(isRateLimited(rateLimited(RATE_LIMIT_STDERR))).toBe(true);
  });

  it("matches a `code` 1302 without any 429", () => {
    expect(
      isRateLimited(rateLimited('{"code":"1302","message":"Rate limit reached for requests"}')),
    ).toBe(true);
    expect(isRateLimited(rateLimited("Error: code: 1302"))).toBe(true);
    expect(isRateLimited(rateLimited("provider returned code=1302"))).toBe(true);
  });

  it("matches 1302 in brackets or opening a line", () => {
    expect(isRateLimited(rateLimited("API error [1302]: rate limit"))).toBe(true);
    expect(isRateLimited(rateLimited("Request failed\n1302: Rate limit reached"))).toBe(true);
  });

  it("matches uppercase and lowercase wording", () => {
    expect(isRateLimited(rateLimited("HTTP 429 Too Many Requests"))).toBe(true);
    expect(isRateLimited(rateLimited("http 429 too many requests"))).toBe(true);
    expect(isRateLimited(rateLimited("STATUS 429: RATE LIMIT REACHED"))).toBe(true);
    expect(isRateLimited(rateLimited("status 429, request was throttled"))).toBe(true);
  });

  it("does not match a file or line reference", () => {
    expect(isRateLimited(rateLimited("Error at file.ts:429:13: cannot read"))).toBe(false);
    expect(isRateLimited(rateLimited("Error at file.ts:429:13: rate limit handler"))).toBe(false);
    expect(isRateLimited(rateLimited("Failed at line 1302 of goldfish.ts"))).toBe(false);
    expect(isRateLimited(rateLimited("line 429 raised a rate limit"))).toBe(false);
  });

  it("does not match digits inside a longer number or word", () => {
    expect(isRateLimited(rateLimited("14290 bytes, rate limit"))).toBe(false);
    expect(isRateLimited(rateLimited("code: 13028"))).toBe(false);
    expect(isRateLimited(rateLimited("x1302 rate limit"))).toBe(false);
  });

  it("does not match insufficient_quota without a 429", () => {
    expect(
      isRateLimited(
        rateLimited('{"code":"insufficient_quota","message":"You exceeded your quota"}'),
      ),
    ).toBe(false);
  });

  it("does not match a standalone 429 without rate-limit wording", () => {
    expect(isRateLimited(rateLimited("Error: status 429 in traceback"))).toBe(false);
    expect(isRateLimited(rateLimited("429"))).toBe(false);
  });

  it("does not match an empty stderr or an exit-code-only failure", () => {
    expect(isRateLimited(child({ status: "error", errorMessage: "exited with code 1" }))).toBe(
      false,
    );
  });

  it("returns false for a timeout status whose stderr says `429 Rate limit reached`", () => {
    expect(isRateLimited(child({ status: "timeout", stderr: "429 Rate limit reached" }))).toBe(
      false,
    );
    expect(isRateLimited(child({ status: "ok", stderr: "429 Rate limit reached" }))).toBe(false);
  });

  it("inspects the complete stderr, not only the tail", () => {
    const stderr = `${RATE_LIMIT_STDERR}\n${"trace line\n".repeat(200)}`;
    const result = child({ status: "error", stderr, stderrTail: stderr.slice(-500) });
    expect(result.stderrTail).not.toContain("429");
    expect(isRateLimited(result)).toBe(true);
  });

  it("also inspects the error message, where JSON mode surfaces provider errors", () => {
    expect(
      isRateLimited({ status: "error", errorMessage: "Provider error: 429 Too Many Requests" }),
    ).toBe(true);
    expect(
      isRateLimited({
        status: "error",
        errorMessage: '{"code":"1302","message":"Rate limit reached for requests"}',
      }),
    ).toBe(true);
    expect(isRateLimited({ status: "error", errorMessage: "Provider error: code 1302" })).toBe(
      true,
    );
    expect(isRateLimited({ status: "error", errorMessage: "Provider error: file.ts:429:13" })).toBe(
      false,
    );
    expect(isRateLimited({ status: "error", errorMessage: "exited with code 1" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Backoff knob
// ---------------------------------------------------------------------------

describe("getGoldfishRetryBackoffMs", () => {
  const previous = process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS;
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS;
    } else {
      process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS = previous;
    }
  });

  it("Backoff defaults to 30000 when unset", () => {
    delete process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS;
    expect(getGoldfishRetryBackoffMs()).toBe(30000);
  });

  it("Backoff uses a valid value", () => {
    process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS = "5000";
    expect(getGoldfishRetryBackoffMs()).toBe(5000);
  });

  it("Backoff falls back to 30000 for a non-numeric value", () => {
    process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS = "soon";
    expect(getGoldfishRetryBackoffMs()).toBe(30000);
  });

  it("Backoff falls back to 30000 for 0", () => {
    process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS = "0";
    expect(getGoldfishRetryBackoffMs()).toBe(30000);
  });

  it("Backoff floors a fractional value", () => {
    process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS = "1500.9";
    expect(getGoldfishRetryBackoffMs()).toBe(1500);
  });
});

// ---------------------------------------------------------------------------
// Reviewer batch
// ---------------------------------------------------------------------------

interface ScriptedRun {
  prompt: string;
  inFlight: number;
}

function makeRunner(script: Record<string, GoldfishChildResult[]>) {
  const runs: ScriptedRun[] = [];
  let inFlight = 0;
  const run = async (prompt: string): Promise<GoldfishChildResult> => {
    inFlight += 1;
    runs.push({ prompt, inFlight });
    await Promise.resolve();
    inFlight -= 1;
    const next = script[prompt]?.shift();
    if (!next) {
      throw new Error(`no scripted result for ${prompt}`);
    }
    return next;
  };
  return { run, runs };
}

function makeWait() {
  const waits: number[] = [];
  const wait = async (ms: number) => {
    waits.push(ms);
  };
  return { wait, waits };
}

const BACKOFF = 1234;

describe("runReviewerBatch", () => {
  it("retries a rate-limited first attempt once: run twice, wait once with the backoff, outcome ok and retried", async () => {
    const runner = makeRunner({ a: [rateLimited(), ok("Severity: Nit\nScope: 1-2")] });
    const { wait, waits } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 3,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs.map((r) => r.prompt)).toEqual(["a", "a"]);
    expect(waits).toEqual([BACKOFF]);
    expect(outcomes).toEqual([
      {
        status: "ok",
        stdout: "Severity: Nit\nScope: 1-2",
        stderrTail: undefined,
        exitCode: undefined,
        errorMessage: undefined,
        retried: true,
      },
    ]);
  });

  it("never waits or retries when nothing was rate-limited", async () => {
    const runner = makeRunner({ a: [ok()], b: [child({ status: "error", stderr: "boom" })] });
    const { wait, waits } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a", "b"],
      run: runner.run,
      concurrency: 2,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs).toHaveLength(2);
    expect(waits).toEqual([]);
    expect(outcomes.map((o) => o.retried)).toEqual([false, false]);
  });

  it("does not retry: a non-rate-limit error and a timeout in one run cause no second run and no wait", async () => {
    const runner = makeRunner({
      a: [
        child({
          status: "error",
          stderr: "TypeError: boom",
          exitCode: 1,
          errorMessage: "exited with code 1",
        }),
      ],
      b: [child({ status: "timeout" })],
    });
    const { wait, waits } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a", "b"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs.map((r) => r.prompt)).toEqual(["a", "b"]);
    expect(waits).toEqual([]);
    expect(outcomes.map((o) => [o.status, o.retried])).toEqual([
      ["error", false],
      ["timeout", false],
    ]);
  });

  it("produces one run for an aborted child (error / aborted by user)", async () => {
    const runner = makeRunner({
      a: [child({ status: "error", errorMessage: "aborted by user" })],
    });
    const { wait, waits } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 3,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(outcomes[0]).toMatchObject({
      status: "error",
      errorMessage: "aborted by user",
      retried: false,
    });
  });

  it("runs the retry alone, only after every first attempt has resolved", async () => {
    let releaseSlow: () => void = () => {};
    const slowDone = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const scripted = makeRunner({ fast: [rateLimited(), ok()], slow: [ok()] });
    const started: string[] = [];
    const finishedFirsts: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const retryInFlight: number[] = [];
    const runCount: Record<string, number> = {};
    const run = async (prompt: string): Promise<GoldfishChildResult> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started.push(prompt);
      runCount[prompt] = (runCount[prompt] ?? 0) + 1;
      if (runCount[prompt] === 1 && prompt === "slow") {
        await slowDone;
      }
      const result = await scripted.run(prompt);
      if (runCount[prompt] === 1) {
        finishedFirsts.push(prompt);
      } else {
        retryInFlight.push(inFlight);
      }
      inFlight -= 1;
      return result;
    };
    const { wait, waits } = makeWait();
    const batch = runReviewerBatch({
      plans: ["fast", "slow"],
      run,
      concurrency: 2,
      backoffMs: BACKOFF,
      wait,
    });
    await vi.waitFor(() => expect(finishedFirsts).toEqual(["fast"]));
    expect(started).toEqual(["fast", "slow"]); // slow still running
    expect(waits).toEqual([]);
    releaseSlow(); // the retry can only start after slow resolves
    await vi.waitFor(() => expect(started).toEqual(["fast", "slow", "fast"]));
    const outcomes = await batch;
    expect(maxInFlight).toBe(2);
    expect(retryInFlight).toEqual([1]);
    expect(waits).toEqual([BACKOFF]);
    expect(outcomes.map((o) => o.retried)).toEqual([true, false]);
  });

  it("keeps the first attempt's stderrTail and composes errorMessage when the retry fails", async () => {
    const first = rateLimited();
    const runner = makeRunner({
      a: [
        first,
        child({
          status: "error",
          stderr: "second boom",
          stderrTail: "second boom",
          exitCode: 2,
          errorMessage: "exited with code 2",
        }),
      ],
    });
    const { wait } = makeWait();
    const [outcome] = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
    });
    expect(outcome).toMatchObject({
      status: "error",
      exitCode: 2,
      stderrTail: first.stderrTail,
      retried: true,
    });
    expect(outcome.errorMessage).toBe(
      'exited with code 2 (retried once after a rate limit; first attempt: exited with code 1 — 429: {"code":"1302","message":"Rate limit reached for requests"})',
    );
    expect(outcome.stderrTail).not.toContain("second boom");
  });

  it("names a retried reviewer as timed out when the retry times out, keeping the first attempt's tail", async () => {
    const first = rateLimited(`${RATE_LIMIT_STDERR}\n${"trace\n".repeat(200)}`);
    const runner = makeRunner({ a: [first, child({ status: "timeout", stdout: "partial" })] });
    const { wait } = makeWait();
    const [outcome] = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
    });
    expect(outcome).toMatchObject({
      status: "timeout",
      stdout: "partial",
      stderrTail: first.stderrTail,
      retried: true,
    });
    expect(outcome.stderrTail).not.toContain("429");
    expect(outcome.errorMessage).toBe(
      `timed out (retried once after a rate limit; first attempt: exited with code 1 — ${singleLine(first.stderrTail)})`,
    );
  });

  it("does not run a third time when the retry is rate-limited again", async () => {
    const runner = makeRunner({ a: [rateLimited(), rateLimited("429 Rate limit reached")] });
    const { wait, waits } = makeWait();
    const [outcome] = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 3,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs).toHaveLength(2);
    expect(waits).toEqual([BACKOFF]);
    expect(outcome).toMatchObject({ status: "error", retried: true });
    expect(outcome.errorMessage).toContain("first attempt: exited with code 1 — 429");
  });

  it("retries two rate-limited reviewers one after the other", async () => {
    const runner = makeRunner({ a: [rateLimited(), ok()], b: [rateLimited(), ok()], c: [ok()] });
    const { wait, waits } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a", "b", "c"],
      run: runner.run,
      concurrency: 3,
      backoffMs: BACKOFF,
      wait,
    });
    expect(runner.runs.map((r) => r.prompt).slice(3)).toEqual(["a", "b"]);
    expect(runner.runs[4].inFlight).toBeLessThanOrEqual(1);
    expect(waits).toEqual([BACKOFF, BACKOFF]);
    expect(outcomes.map((o) => o.retried)).toEqual([true, true, false]);
  });

  it("keeps input order in the results", async () => {
    const runner = makeRunner({
      a: [rateLimited(), ok("A")],
      b: [ok("B")],
      c: [rateLimited(), ok("C")],
    });
    const { wait } = makeWait();
    const outcomes = await runReviewerBatch({
      plans: ["a", "b", "c"],
      run: runner.run,
      concurrency: 3,
      backoffMs: BACKOFF,
      wait,
    });
    expect(outcomes.map((o) => [o.stdout, o.retried])).toEqual([
      ["A", true],
      ["B", false],
      ["C", true],
    ]);
  });

  it("carries the retry's usage and seconds into a successful retried outcome", async () => {
    const usage = {
      model: "provider/model",
      calls: 2,
      input: 10,
      cacheRead: 0,
      output: 5,
      cost: 0.01,
    };
    const runner = makeRunner({
      a: [rateLimited(), child({ status: "ok", stdout: "A", usage, seconds: 7 })],
    });
    const { wait, waits } = makeWait();
    const [outcome] = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
    });
    expect(waits).toEqual([BACKOFF]);
    expect(outcome).toMatchObject({ status: "ok", retried: true, usage, seconds: 7 });
  });

  it("a failed retry carries the retry's usage and seconds, with the first attempt's tail", async () => {
    const retryUsage = { calls: 1, input: 4, cacheRead: 0, output: 1, cost: 0 };
    const first = rateLimited();
    const runner = makeRunner({
      a: [
        first,
        child({
          status: "error",
          stderr: "second boom",
          stderrTail: "second boom",
          exitCode: 2,
          errorMessage: "exited with code 2",
          usage: retryUsage,
          seconds: 3,
        }),
      ],
    });
    const { wait } = makeWait();
    const [outcome] = await runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
    });
    expect(outcome).toMatchObject({
      status: "error",
      retried: true,
      usage: retryUsage,
      seconds: 3,
      stderrTail: first.stderrTail,
    });
  });

  it("rejects without calling the wait or the runner again when the signal is aborted before the retry phase", async () => {
    const controller = new AbortController();
    const runner = makeRunner({ a: [rateLimited()] });
    const { wait, waits } = makeWait();
    const run = async (prompt: string) => {
      const result = await runner.run(prompt);
      controller.abort();
      return result;
    };
    await expect(
      runReviewerBatch({
        plans: ["a"],
        run,
        concurrency: 1,
        backoffMs: BACKOFF,
        wait,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(runner.runs).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it("rejects during the wait when the signal aborts, without running the retry", async () => {
    const controller = new AbortController();
    const runner = makeRunner({ a: [rateLimited(), ok()] });
    const waits: number[] = [];
    const wait = (ms: number) => {
      waits.push(ms);
      return new Promise<void>(() => {});
    };
    const batch = runReviewerBatch({
      plans: ["a"],
      run: runner.run,
      concurrency: 1,
      backoffMs: BACKOFF,
      wait,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(waits).toEqual([BACKOFF]));
    controller.abort();
    await expect(batch).rejects.toThrow();
    expect(runner.runs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Report, tool result and all-failed message
// ---------------------------------------------------------------------------

function outcome(
  name: string,
  partial: Partial<ReviewerOutcome> & { status: ReviewerOutcome["status"] },
  standard?: string,
): ReviewerOutcome & { reviewer: { canonicalName: string }; standard?: { canonicalName: string } } {
  return {
    stdout: "",
    retried: false,
    ...partial,
    reviewer: { canonicalName: name },
    standard: standard ? { canonicalName: standard } : undefined,
  };
}

const FIRST_TAIL = '429: {"code":"1302","message":"Rate limit reached for requests"}';
const failedRetry = (name: string, standard?: string) =>
  outcome(
    name,
    {
      status: "error",
      stderrTail: FIRST_TAIL,
      errorMessage: `exited with code 1 (retried once after a rate limit; first attempt: exited with code 1 — ${FIRST_TAIL})`,
      retried: true,
    },
    standard,
  );

describe("buildGoldfishReport", () => {
  const base = { targetFile: "docs/design.md", mode: "review" };

  it("lists and heads a retried success as retried once after a rate limit, with its standard", () => {
    const report = buildGoldfishReport({
      ...base,
      outcomes: [
        outcome(
          "zoom_out",
          { status: "ok", stdout: "Severity: Blocker\nScope: 3", retried: true },
          "zoom-out-standard",
        ),
        outcome("style", { status: "ok", stdout: "No findings." }),
      ],
    });
    expect(report).toContain(
      "  - zoom_out (ok) (retried once after a rate limit) (standard: zoom-out-standard)\n",
    );
    expect(report).toContain("  - style (ok)\n");
    expect(report).toContain(
      "## zoom_out (ok, retried once after a rate limit)\n\nSeverity: Blocker\nScope: 3",
    );
    expect(report).toContain("## style (ok)\n\nNo findings.");
    expect(report).not.toContain("(stderr tail)");
  });

  it("shows the first attempt's stderr tail under a retried failure's heading", () => {
    const report = buildGoldfishReport({ ...base, outcomes: [failedRetry("zoom_out")] });
    expect(report).toContain("  - zoom_out (error) (retried once after a rate limit)\n");
    expect(report).toContain("## zoom_out (error, retried once after a rate limit)\n");
    expect(report).toContain(`(stderr tail)\n${FIRST_TAIL}`);
    expect(report).toContain(
      `(error: exited with code 1 (retried once after a rate limit; first attempt: exited with code 1 — ${FIRST_TAIL}))`,
    );
  });

  it("keeps the standard note after the retried note for a retried failure", () => {
    const report = buildGoldfishReport({
      ...base,
      outcomes: [failedRetry("zoom_out", "zoom-out-standard")],
    });
    expect(report).toContain(
      "  - zoom_out (error) (retried once after a rate limit) (standard: zoom-out-standard)\n",
    );
  });

  it("renders a reviewer that was not retried exactly as before", () => {
    const report = buildGoldfishReport({
      ...base,
      outcomes: [
        outcome("style", {
          status: "error",
          stderrTail: "boom",
          errorMessage: "exited with code 1",
        }),
      ],
    });
    expect(report).toContain("  - style (error)\n");
    expect(report).toContain(
      "## style (error)\n\n(no output)\n\n(stderr tail)\nboom\n\n(error: exited with code 1)",
    );
    expect(report).not.toContain("retried");
  });

  it("appends the Usage line to a reviewer's list entry, after the retried and standard notes", () => {
    const report = buildGoldfishReport({
      ...base,
      outcomes: [
        outcome(
          "zoom_out",
          {
            status: "ok",
            stdout: "Severity: Nit",
            retried: true,
            usage: {
              model: "provider/model",
              calls: 2,
              input: 10,
              cacheRead: 0,
              output: 5,
              cost: 0.5,
            },
            seconds: 7,
          },
          "zoom-out-standard",
        ),
        outcome("style", { status: "ok", stdout: "No findings." }),
      ],
    });
    expect(report).toContain(
      "  - zoom_out (ok) (retried once after a rate limit) (standard: zoom-out-standard) — Usage: 2 calls, 10 in, 0 cache, 5 out, 7 s, model provider/model, cost 0.5\n",
    );
    expect(report).toContain("  - style (ok)\n");
  });
});

describe("buildAllFailedMessage", () => {
  it("marks a retried reviewer and carries the first attempt's stderr marker", () => {
    const message = buildAllFailedMessage([
      failedRetry("zoom_out"),
      outcome("style", { status: "timeout" }),
    ]);
    expect(message).toBe(
      `All 2 egm_goldfish reviewers failed.\nzoom_out (error, retried once after a rate limit): ${singleLine(failedRetry("zoom_out").errorMessage)}\nstyle (timeout): no output`,
    );
    expect(message).toContain(
      `zoom_out (error, retried once after a rate limit): exited with code 1 (retried once after a rate limit; first attempt: exited with code 1 — ${FIRST_TAIL})`,
    );
  });

  it("appends one Usage line per reviewer that recorded usage, after the reviewer lines", () => {
    const message = buildAllFailedMessage([
      failedRetry("zoom_out"),
      outcome("style", {
        status: "timeout",
        usage: { calls: 1, input: 4, cacheRead: 0, output: 2, cost: 0 },
        seconds: 3,
      }),
    ]);
    const lines = message.split("\n");
    expect(lines[0]).toBe("All 2 egm_goldfish reviewers failed.");
    expect(lines.at(-1)).toBe("style (timeout) — Usage: 1 calls, 4 in, 0 cache, 2 out, 3 s");
    expect(lines).toHaveLength(4);
  });
});

describe("buildToolResultText", () => {
  const tally = { blocker: 0, major: 0, nit: 1 };

  it("inserts the retried line after the summary and marks a failed retried reviewer", () => {
    const text = buildToolResultText({
      reportPath: "/tmp/r.md",
      okCount: 1,
      outcomes: [outcome("style", { status: "ok", retried: true }), failedRetry("zoom_out")],
      tally,
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "Findings written to /tmp/r.md. Reviewers: 1 ok, 1 failed. Findings tally: 0 Blocker, 0 Major, 1 Nit.",
    );
    expect(lines[1]).toBe("Retried once after a rate limit: style, zoom_out.");
    expect(lines[2]).toBe(
      `Reviewer zoom_out: error (retried once after a rate limit) — exited with code 1 (retried once after a rate limit; first attempt: exited with code 1 — ${FIRST_TAIL})`,
    );
    expect(lines).toHaveLength(3);
  });

  it("omits the retried line when no reviewer was retried", () => {
    const text = buildToolResultText({
      reportPath: "/tmp/r.md",
      okCount: 1,
      outcomes: [outcome("style", { status: "ok" }), outcome("zoom_out", { status: "timeout" })],
      tally,
    });
    expect(text.split("\n")).toEqual([
      "Findings written to /tmp/r.md. Reviewers: 1 ok, 1 failed. Findings tally: 0 Blocker, 0 Major, 1 Nit.",
      "Reviewer zoom_out: timeout — no stderr captured",
    ]);
  });

  it("appends one Usage line per reviewer that recorded usage, also for retried ones", () => {
    const text = buildToolResultText({
      reportPath: "/tmp/r.md",
      okCount: 1,
      outcomes: [
        outcome("style", {
          status: "ok",
          retried: true,
          usage: {
            model: "provider/model",
            calls: 2,
            input: 10,
            cacheRead: 0,
            output: 5,
            cost: 0.5,
          },
          seconds: 7,
        }),
        failedRetry("zoom_out"),
      ],
      tally,
    });
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "Findings written to /tmp/r.md. Reviewers: 1 ok, 1 failed. Findings tally: 0 Blocker, 0 Major, 1 Nit.",
    );
    expect(lines[1]).toBe("Retried once after a rate limit: style, zoom_out.");
    expect(lines.at(-1)).toBe(
      "style (ok) — Usage: 2 calls, 10 in, 0 cache, 5 out, 7 s, model provider/model, cost 0.5",
    );
    expect(lines).toHaveLength(4);
  });
});
