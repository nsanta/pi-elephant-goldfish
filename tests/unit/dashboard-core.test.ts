/**
 * Tests for the local dashboard server's pure helpers: host allowlist,
 * realpath file confinement, markdown/job/run listings, and symlink skipping.
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  allowedHost,
  confinedFile,
  listJobIds,
  listRunSummaries,
  markdownFiles,
} from "../../factory/bin/lib/dashboard-core.ts";

describe("dashboard-core", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const d = mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  it("allows only loopback Host headers", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.1:8000",
      "localhost:1234",
      "[::1]:8000",
      "LOCALHOST",
    ]) {
      expect(allowedHost(host), host).toBe(true);
    }
    for (const host of [
      undefined,
      "",
      "evil.example",
      "127.0.0.1.evil.example",
      "localhost.evil",
    ]) {
      expect(allowedHost(host), String(host)).toBe(false);
    }
  });

  it("confines files to the root by realpath and allows '..'-prefixed names inside it", () => {
    const outer = tempDir("egm-dash-outer-");
    const root = path.join(outer, "factory");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "page.html"), "ok");
    writeFileSync(path.join(root, "..notes.md"), "inside");
    writeFileSync(path.join(outer, "secret.txt"), "secret");
    symlinkSync(path.join(outer, "secret.txt"), path.join(root, "escape.txt"));

    expect(confinedFile(root, path.join(root, "page.html"))).toBe(
      realpathSync(path.join(root, "page.html")),
    );
    expect(confinedFile(root, path.join(root, "..notes.md"))).toBe(
      realpathSync(path.join(root, "..notes.md")),
    );
    expect(confinedFile(root, path.join(root, "..", "secret.txt"))).toBeNull();
    expect(confinedFile(root, path.join(root, "escape.txt"))).toBeNull();
    expect(confinedFile(root, root)).toBeNull();
    expect(confinedFile(root, path.join(root, "missing.txt"))).toBeNull();
  });

  it("lists markdown files recursively in sorted posix paths and skips symlinks", () => {
    const root = tempDir("egm-dash-md-");
    const outside = tempDir("egm-dash-out-");
    mkdirSync(path.join(root, "round-1"), { recursive: true });
    writeFileSync(path.join(root, "build.md"), "b");
    writeFileSync(path.join(root, "round-1", "checks.md"), "c");
    writeFileSync(path.join(root, "round-1", "notes.txt"), "t");
    writeFileSync(path.join(outside, "leak.md"), "leak");
    symlinkSync(path.join(outside, "leak.md"), path.join(root, "linked.md"));
    symlinkSync(outside, path.join(root, "linked-dir"));

    expect(markdownFiles(root)).toEqual(["build.md", "round-1/checks.md"]);
  });

  it("lists job folders with a job.json (excluding _runs) and run summaries newest first", () => {
    const jobs = tempDir("egm-dash-jobs-");
    mkdirSync(path.join(jobs, "002-beta"));
    mkdirSync(path.join(jobs, "001-alpha"));
    mkdirSync(path.join(jobs, "not-a-job"));
    writeFileSync(path.join(jobs, "001-alpha", "job.json"), "{}");
    writeFileSync(path.join(jobs, "002-beta", "job.json"), "{}");
    expect(listJobIds(jobs)).toEqual(["001-alpha", "002-beta"]);
    expect(listJobIds(path.join(jobs, "missing"))).toEqual([]);

    const runs = path.join(jobs, "_runs");
    mkdirSync(runs);
    const older = path.join(runs, "run-20260101T000000Z.html");
    const newer = path.join(runs, "run-20260102T000000Z.html");
    writeFileSync(older, "old");
    writeFileSync(newer, "new");
    writeFileSync(path.join(runs, "notes.html"), "x");
    utimesSync(older, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    utimesSync(newer, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    expect(listRunSummaries(jobs)).toEqual([
      "run-20260102T000000Z.html",
      "run-20260101T000000Z.html",
    ]);
  });
});
