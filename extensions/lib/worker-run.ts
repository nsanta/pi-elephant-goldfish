/**
 * Read-write EGM bootstrap worker child runner.
 *
 * Runs `pi --print` children with write/edit tools so bootstrap workers can
 * generate and correct contract files, confined to the target tree by the
 * bootstrap-guard extension. The process lifecycle (spawn, timeout, abort,
 * bounded output capture) is the shared child-process runner.
 */
import path from "node:path";
import {
  PI_UNAVAILABLE_GUIDANCE,
  findPiBinary,
  runChildProcess,
  type ChildResult,
  type ChildStatus,
} from "./child-process.ts";
import { PACKAGE_ROOT } from "./paths.ts";

const WORKER_TOOLS = "read,grep,find,ls,write,edit";
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_CONCURRENT = 3;
/** Guard extension loaded into each worker; confines write/edit to the target root. */
const GUARD_EXTENSION_PATH = path.join(PACKAGE_ROOT, "extensions", "lib", "bootstrap-guard.ts");
const GUARD_ROOT_FLAG = "--egm-bootstrap-root";

export { PI_UNAVAILABLE_GUIDANCE, findPiBinary };
export type WorkerStatus = ChildStatus;
export type WorkerChildResult = ChildResult;

/** Bootstrap worker child timeout in ms (`EGM_BOOTSTRAP_TIMEOUT_MS`, default 900000, clamped >= 1). */
export function getBootstrapTimeoutMs(): number {
  const raw = Number(process.env.EGM_BOOTSTRAP_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(1, Math.floor(raw));
}

/** Max simultaneous worker children (`EGM_BOOTSTRAP_MAX_CONCURRENT`, default 3, clamped >= 1). */
export function getBootstrapMaxConcurrent(): number {
  const raw = Number(process.env.EGM_BOOTSTRAP_MAX_CONCURRENT);
  if (!Number.isFinite(raw) || raw < 1) {
    return DEFAULT_MAX_CONCURRENT;
  }
  return Math.max(1, Math.floor(raw));
}

/**
 * Run one read-write `pi --print` worker child. Resolves (never rejects);
 * failures are encoded in `status`. Kills the child on timeout (SIGTERM then
 * SIGKILL after 5s) and on outer abort.
 */
export async function runWorkerChild(
  prompt: string,
  workspaceRoot: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  toolsFlag: string = WORKER_TOOLS,
): Promise<WorkerChildResult> {
  const piBinary = findPiBinary();
  if (!piBinary) {
    return {
      status: "error",
      stdout: "",
      stderr: "",
      exitCode: null,
      errorMessage: PI_UNAVAILABLE_GUIDANCE,
    };
  }
  return runChildProcess({
    binary: piBinary,
    args: [
      "--print",
      "--no-session",
      "--tools",
      toolsFlag,
      "-e",
      GUARD_EXTENSION_PATH,
      GUARD_ROOT_FLAG,
      path.resolve(workspaceRoot),
      prompt,
    ],
    cwd: workspaceRoot,
    timeoutMs,
    signal,
    unavailableGuidance: PI_UNAVAILABLE_GUIDANCE,
  });
}

/**
 * Bounded-concurrency job pool. Results keep the input order. `fn` receives
 * each job plus the outer abort signal (undefined when none was supplied).
 */
export async function runPool<T, R>(
  jobs: T[],
  concurrency: number,
  fn: (job: T, signal: AbortSignal | undefined) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, jobs.length)) },
    async () => {
      while (nextIndex < jobs.length) {
        const index = nextIndex++;
        results[index] = await fn(jobs[index], signal);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
