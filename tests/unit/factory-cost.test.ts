/**
 * Tests for the factory's cost/token accounting helpers (factory/bin/lib/cost.ts),
 * including a temp-scaffolded session tree for scanCost.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addTokens,
  plusTokens,
  promptText,
  readJsonLines,
  round2,
  scanCost,
  sessionsDir,
  tokenTotal,
  zeroTokens,
} from "../../factory/bin/lib/cost.ts";

describe("cost helpers", () => {
  const dirs: string[] = [];
  const savedSessionFile = process.env.PI_SESSION_FILE;
  const savedSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
    if (savedSessionFile === undefined) delete process.env.PI_SESSION_FILE;
    else process.env.PI_SESSION_FILE = savedSessionFile;
    if (savedSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = savedSessionDir;
  });

  function tempDir(prefix: string): string {
    const d = mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  it("adds token buckets and computes totals", () => {
    const a = zeroTokens();
    addTokens(a, { input: 10, cacheRead: 5, output: 2 });
    addTokens(a, {}); // missing usage fields count as 0, still one call
    expect(a).toEqual({ in: 10, cache: 5, out: 2, calls: 2 });
    const b = zeroTokens();
    plusTokens(b, a);
    plusTokens(b, { in: 1, cache: 2, out: 3, calls: 4 });
    expect(b).toEqual({ in: 11, cache: 7, out: 5, calls: 6 });
    expect(tokenTotal(b)).toBe(23);
    expect(round2(0.875)).toBe(0.88);
  });

  it("extracts prompt text from string and block content", () => {
    expect(promptText({ message: { content: "hello" } })).toBe("hello");
    expect(
      promptText({ message: { content: [{ type: "text", text: "a" }, null, { text: "b" }] } }),
    ).toBe("a b");
  });

  it("reads JSONL line by line, skipping malformed and empty lines", () => {
    const dir = tempDir("egm-cost-jsonl-");
    const file = path.join(dir, "session.jsonl");
    writeFileSync(file, ['{"a":1}', "", "{broken", '{"b":2}', ""].join("\n"));
    expect(readJsonLines(file)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("encodes the session folder from the repo and honors PI_SESSION_FILE", () => {
    const root = tempDir("egm-cost-sessions-");
    process.env.PI_CODING_AGENT_SESSION_DIR = root;
    delete process.env.PI_SESSION_FILE;
    const expected = path.join(root, "--home-user-proj--");
    expect(sessionsDir("/home/user/proj")).toBe(expected);

    const live = path.join(expected, "session.jsonl");
    process.env.PI_SESSION_FILE = live;
    expect(sessionsDir("/home/user/proj")).toBe(expected);
    process.env.PI_SESSION_FILE = path.join(root, "--other--", "session.jsonl");
    expect(sessionsDir("/home/user/proj")).toBe(expected);
  });

  it("scans child and orchestrator sessions, dedupes entries and attributes report cost", () => {
    const root = tempDir("egm-cost-scan-");
    const repo = path.join(root, "repo");
    const jobsDir = path.join(root, "jobs");
    const sessionsRoot = path.join(root, "sessions");
    const jobId = "001-demo";
    mkdirSync(path.join(jobsDir, jobId), { recursive: true });
    const needle = `Job folder: ${path.join(jobsDir, jobId)}/`;
    const job = {
      id: jobId,
      started: "2026-01-01T00:00:00Z",
      ended: "2026-01-01T01:00:00Z",
    };

    const childRun = path.join(sessionsRoot, "--repo--", "run-a", "run-1", "session.jsonl");
    const reportRun = path.join(sessionsRoot, "--repo--", "run-b", "run-1", "session.jsonl");
    mkdirSync(path.dirname(childRun), { recursive: true });
    mkdirSync(path.dirname(reportRun), { recursive: true });
    const user = (content: string) =>
      JSON.stringify({ type: "message", message: { role: "user", content } });
    const assistant = (
      id: string,
      timestamp: string,
      total: number,
      provider = "nan",
      model = "glm",
    ) =>
      JSON.stringify({
        type: "message",
        id,
        timestamp,
        message: {
          role: "assistant",
          provider,
          model,
          usage: {
            input: id === "m2" ? 40 : 100,
            cacheRead: id === "m2" ? 0 : 20,
            output: id === "m2" ? 5 : 10,
            cost: { total },
          },
        },
      });
    writeFileSync(
      childRun,
      [
        user(`${needle} review this`),
        assistant("m1", "2026-01-01T00:10:00Z", 0.5),
        assistant("m1", "2026-01-01T00:10:00Z", 0.5), // duplicate entry ignored
        "{malformed",
        assistant("m2", "2026-01-01T00:20:00Z", 0.25),
      ].join("\n"),
    );
    writeFileSync(
      reportRun,
      [
        user(`${needle} ${"Forge the HTML report"}`),
        assistant("m3", "2026-01-01T00:30:00Z", 0.125, "other", "z"),
      ].join("\n"),
    );
    writeFileSync(
      path.join(sessionsRoot, "orch.jsonl"),
      [
        user("Load the `factory` skill and run"),
        JSON.stringify({
          type: "message",
          id: "o1",
          timestamp: "2026-01-01T00:05:00Z",
          message: { role: "assistant", usage: { input: 7, cacheRead: 3, output: 2 } },
        }),
        JSON.stringify({
          type: "message",
          id: "o1",
          timestamp: "2026-01-01T00:05:00Z",
          message: { role: "assistant", usage: { input: 7, cacheRead: 3, output: 2 } },
        }),
        JSON.stringify({
          type: "message",
          id: "o2",
          timestamp: "2026-01-01T02:00:00Z", // outside the job window
          message: { role: "assistant", usage: { input: 99 } },
        }),
      ].join("\n"),
    );

    const [total, spend, reportTotal, tokens] = scanCost(job, { repo, jobsDir, sessionsRoot });
    expect(total).toBe(0.88);
    expect(reportTotal).toBe(0.13);
    expect(spend).toEqual({ "nan/glm": 0.75, "other/z": 0.13 });
    expect(tokens.models).toEqual({
      "nan/glm": { in: 140, cache: 20, out: 15, calls: 2 },
      "other/z": { in: 100, cache: 20, out: 10, calls: 1 },
    });
    expect(tokens.orchestrator).toEqual({ in: 7, cache: 3, out: 2, calls: 1 });
  });
});
