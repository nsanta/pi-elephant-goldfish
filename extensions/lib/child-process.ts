/**
 * Shared child-process runner for zero-context `pi` children (Goldfish
 * reviewers and bootstrap workers).
 *
 * Spawns with an argv array (never a shell), enforces a per-child timeout
 * (SIGTERM, then SIGKILL after a grace period), honors an outer abort signal,
 * and captures stdout/stderr with UTF-8 decoding and bounded memory.
 *
 * Node builtins only, so it is testable without the Pi host runtime.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import {
  MAX_CHILD_STDERR_CHARS,
  MAX_CHILD_STDOUT_CHARS,
  appendCapped,
  appendTailCapped,
} from "./child-stream.ts";

const STDERR_TAIL_CHARS = 500;
const KILL_ESCALATION_MS = 5_000;

/** Default guidance when `pi` cannot be executed (a same-context fallback is never a Goldfish). */
export const PI_UNAVAILABLE_GUIDANCE =
  "The pi binary is unavailable, so zero-context Goldfish delegation cannot run. Stop and tell the user: a review in the same context is not a Goldfish review.";

export type ChildStatus = "ok" | "timeout" | "error";

export interface ChildResult {
  status: ChildStatus;
  stdout: string;
  /** Full stderr retained (capped tail), for guard markers and diagnostics. */
  stderr: string;
  stderrTail?: string;
  exitCode?: number | null;
  errorMessage?: string;
}

export interface RunChildOptions {
  /** Executable path/name to run (already resolved by the caller). */
  binary: string;
  /** Full argv after the binary (never passed through a shell). */
  args: string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Error text used when spawn fails with ENOENT. */
  unavailableGuidance?: string;
}

/** Locate an executable `pi` on PATH; null when unresolvable. */
export function findPiBinary(): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "pi");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not executable here; keep scanning.
    }
  }
  return null;
}

/** SIGTERM first, then SIGKILL after a grace period if the child lingers. */
export function killChildEscalating(child: ChildProcess): void {
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const escalation = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, KILL_ESCALATION_MS);
  escalation.unref?.();
  child.once("close", () => clearTimeout(escalation));
}

/**
 * Run one child process. Resolves (never rejects); failures are encoded in
 * `status`. Kills the child on timeout (SIGTERM then SIGKILL after 5s) and on
 * outer abort.
 */
export function runChildProcess(options: RunChildOptions): Promise<ChildResult> {
  const { binary, args, cwd, timeoutMs, signal } = options;
  const unavailableGuidance = options.unavailableGuidance ?? PI_UNAVAILABLE_GUIDANCE;

  if (signal?.aborted) {
    return Promise.resolve({
      status: "error",
      stdout: "",
      stderr: "",
      exitCode: null,
      errorMessage: "aborted by user",
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timeout: ReturnType<typeof setTimeout> | undefined;

    let child: ChildProcess;
    try {
      child = spawn(binary, args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({ status: "error", stdout: "", stderr: "", exitCode: null, errorMessage: message });
      return;
    }

    const finish = (status: ChildStatus, errorMessage?: string) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", onOuterAbort);
      resolve({
        status,
        stdout,
        stderr,
        stderrTail: stderr ? stderr.slice(-STDERR_TAIL_CHARS) : undefined,
        exitCode: child.exitCode,
        errorMessage,
      });
    };

    const onOuterAbort = () => killChildEscalating(child);
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    timeout = setTimeout(() => {
      timedOut = true;
      killChildEscalating(child);
    }, timeoutMs);

    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk, MAX_CHILD_STDOUT_CHARS);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendTailCapped(stderr, chunk, MAX_CHILD_STDERR_CHARS);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish("error", unavailableGuidance);
        return;
      }
      finish("error", err.message);
    });

    child.on("close", (code, signalName) => {
      if (signal?.aborted) {
        finish("error", "aborted by user");
        return;
      }
      if (timedOut) {
        finish("timeout");
        return;
      }
      if (code === 0) {
        finish("ok");
        return;
      }
      finish(
        "error",
        `exited with code ${code ?? "null"}${signalName ? ` (signal ${signalName})` : ""}`,
      );
    });
  });
}
