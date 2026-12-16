/**
 * Write-confinement guard for EGM bootstrap worker children. Loaded into each
 * worker with `-e` by `runWorkerChild` (never by the parent: the package's
 * `pi.extensions` patterns match only `extensions/*.ts`), with the allowed
 * target root in the `--egm-bootstrap-root` flag this module registers.
 *
 * It blocks `write` and `edit` calls whose resolved path would land outside
 * the target tree (including symlink escapes), and registers no tool, command,
 * shortcut or provider, so it can only narrow what a worker may touch. It
 * writes nothing to stdout/stderr so the worker's JSON return stays clean.
 *
 * Host packages are imported as types only, so the unit tests can drive the
 * default export with a fake extension API object.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** CLI flag the guard registers; the parent passes the absolute target root. */
export const ROOT_FLAG = "egm-bootstrap-root";

const MUTATING_TOOLS = new Set(["write", "edit"]);

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Resolve symlinks in the deepest existing ancestor of `target`, keeping the rest. */
function realpathDeepestAncestor(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  let real = current;
  if (existsSync(current)) {
    try {
      real = realpathSync(current);
    } catch {
      // Keep the lexical path when realpath fails.
    }
  }
  return path.join(real, ...tail);
}

function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/**
 * True when `inputPath` (relative to `cwd` or absolute) resolves to a file
 * inside `root`, after resolving the symlinks of its existing ancestors.
 */
export function isWriteAllowed(inputPath: string, cwd: string, root: string): boolean {
  if (!inputPath || inputPath.includes("\0")) return false;
  const absolute = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(cwd, inputPath);
  return isWithin(realRoot(root), realpathDeepestAncestor(absolute));
}

export default function bootstrapGuard(pi: ExtensionAPI): void {
  pi.registerFlag(ROOT_FLAG, {
    type: "string",
    description: "Absolute target root that bootstrap worker writes must stay inside",
  });

  pi.on("tool_call", (event) => {
    if (!MUTATING_TOOLS.has(event.toolName)) return undefined;
    const input = event.input as { path?: unknown };
    const rawPath = typeof input.path === "string" ? input.path : "";
    const rawRoot = pi.getFlag(ROOT_FLAG);
    const root = typeof rawRoot === "string" && rawRoot.trim() ? rawRoot.trim() : "";
    if (!root) {
      // Fail closed: a worker without the root flag must not write anywhere.
      return {
        block: true,
        reason:
          "Bootstrap write guard is misconfigured (no target root); refusing to modify files.",
      };
    }
    const cwd = root;
    if (isWriteAllowed(rawPath, cwd, root)) return undefined;
    return {
      block: true,
      reason:
        `Bootstrap workers may only write inside the target tree (${root}). ` +
        `The requested path "${rawPath}" resolves outside it.`,
    };
  });
}
