// Pure filesystem and HTTP-guard helpers for the local factory dashboard server.
// Node builtins only; tests/unit/dashboard-core.test.ts pins their behavior.

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** True when `target` is inside `root` (or equal to it). */
function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Every `.md` under `dir`, as posix paths relative to it, sorted; symlinks skipped. */
export function markdownFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      out.push(...markdownFiles(join(dir, entry.name), `${prefix}${entry.name}/`));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(`${prefix}${entry.name}`);
    }
  }
  return out;
}

/** Folders with a job.json, sorted; `_runs` and anything else without one is not a job. */
export function listJobIds(jobsDir: string): string[] {
  if (!existsSync(jobsDir)) return [];
  return readdirSync(jobsDir)
    .sort()
    .filter((name) => !name.startsWith("_") && existsSync(join(jobsDir, name, "job.json")));
}

/** The run summaries in jobs/_runs/, newest first. */
export function listRunSummaries(jobsDir: string): string[] {
  const dir = join(jobsDir, "_runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^run-\d{8}T\d{6}Z\.html$/.test(name))
    .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))
    .map((r) => r.name);
}

/** Only serve requests addressed to the loopback host this server binds. */
export function allowedHost(header: string | undefined): boolean {
  const host = (header ?? "").trim().toLowerCase();
  if (!host) return false;
  const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}

/** Resolve `target` to a real file inside `rootDir`, refusing symlinks that escape it. */
export function confinedFile(rootDir: string, target: string): string | null {
  try {
    const root = realpathSync(rootDir);
    const real = realpathSync(target);
    if (!within(root, real)) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}
