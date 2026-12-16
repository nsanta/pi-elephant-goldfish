/**
 * Tests for the shared child-process runner using real Node child processes
 * (deterministic, no model calls, no Pi host packages needed).
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PI_UNAVAILABLE_GUIDANCE,
  findPiBinary,
  runChildProcess,
} from "../../extensions/lib/child-process.ts";

const NODE = process.execPath;

describe("runChildProcess", () => {
  it("captures stdout, stderr tail, and exit code 0", async () => {
    const result = await runChildProcess({
      binary: NODE,
      args: ["-e", "process.stdout.write('hello'); process.stderr.write('warn')"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });
    expect(result.status).toBe("ok");
    expect(result.stdout).toBe("hello");
    expect(result.stderr).toBe("warn");
    expect(result.stderrTail).toBe("warn");
    expect(result.exitCode).toBe(0);
  });

  it("reports a non-zero exit as error", async () => {
    const result = await runChildProcess({
      binary: NODE,
      args: ["-e", "process.exit(3)"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });
    expect(result.status).toBe("error");
    expect(result.errorMessage).toMatch(/exited with code 3/);
  });

  it("kills a child that exceeds the timeout", async () => {
    const started = Date.now();
    const result = await runChildProcess({
      binary: NODE,
      args: ["-e", "setTimeout(() => {}, 10_000)"],
      cwd: process.cwd(),
      timeoutMs: 150,
    });
    expect(result.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("honors an outer abort signal", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const result = await runChildProcess({
      binary: NODE,
      args: ["-e", "setTimeout(() => {}, 10_000)"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    expect(result.status).toBe("error");
    expect(result.errorMessage).toBe("aborted by user");
  });

  it("returns immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runChildProcess({
      binary: NODE,
      args: ["-e", "process.stdout.write('never')"],
      cwd: process.cwd(),
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    expect(result.status).toBe("error");
    expect(result.stdout).toBe("");
    expect(result.errorMessage).toBe("aborted by user");
  });

  it("maps ENOENT to the unavailable guidance", async () => {
    const result = await runChildProcess({
      binary: path.join(os.tmpdir(), "definitely-not-a-real-binary-egm"),
      args: [],
      cwd: process.cwd(),
      timeoutMs: 1_000,
    });
    expect(result.status).toBe("error");
    expect(result.errorMessage).toBe(PI_UNAVAILABLE_GUIDANCE);
  });
});

describe("findPiBinary", () => {
  const savedPath = process.env.PATH;
  const dirs: string[] = [];
  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  it("finds an executable pi on PATH and returns null when absent", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "egm-pi-bin-"));
    dirs.push(dir);
    process.env.PATH = dir;
    expect(findPiBinary()).toBeNull();
    const fake = path.join(dir, "pi");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n");
    chmodSync(fake, 0o755);
    expect(findPiBinary()).toBe(fake);
  });
});
