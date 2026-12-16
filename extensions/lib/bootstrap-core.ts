/**
 * Pure deterministic core of the EGM bootstrap pipeline: BFS discovery,
 * ignores/pruning, adaptive partitioning, worker-return parsing/validation,
 * roll-up helpers, and the final contract-file verification pass.
 *
 * Host-free (node builtins only), so every function is unit-testable without
 * the Pi runtime. The tool registration and child orchestration stay in
 * bootstrap.ts.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** Directories never entered during BFS (upstream Step 2 ignore list). */
const IGNORED_DIRS = new Set([
  ".git",
  ".antigravity",
  "node_modules",
  "venv",
  ".venv",
  "dist",
  "build",
  "third_party",
]);

/** Manifest files preserved during listing (for verification discovery). */
const MANIFEST_FILES = new Set([
  "package.json",
  "Cargo.toml",
  "go.mod",
  "pyproject.toml",
  "setup.py",
  "pytest.ini",
  "Makefile",
  "BUILD",
  "BUILD.bazel",
]);

export interface DiscoveredTree {
  /** Relative POSIX directory paths ("" = the target root) -> file basenames. */
  dirs: Map<string, string[]>;
  /** Manifest basenames found directly in the target root. */
  manifests: string[];
}

/**
 * Pragmatic ignore-glob subset (documented limitation): a `.gitignore` /
 * `.egmignore` pattern matches a directory when (a) the pattern equals the
 * directory basename, (b) the pattern ends with `/` and its remainder equals
 * the basename, or (c) the pattern is a single-level `*`/`?` glob whose
 * basename form matches. No `**`, no anchoring, no `!` negation, no
 * nested-pattern files: only the patterns at the target root are applied.
 */
function ignorePatternToRegExp(pattern: string): RegExp | null {
  const trimmed = pattern.trim().replace(/\/+$/, ""); // "src/" form matches the basename per the subset
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) return null;
  const source = trimmed
    .replace(/\//g, "\\/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${source}$`);
}

function dirMatchesIgnore(relPath: string, ignoreRes: RegExp[]): boolean {
  const base = relPath.split("/").pop() ?? relPath;
  return ignoreRes.some((re) => re.test(base));
}

/**
 * Upstream Step 2 incremental BFS discovery: level-by-level directory queue
 * (never a recursive glob), skipping ignored/hidden dirs and symlinks, and
 * preserving manifest file names found at the root.
 */
export function discoverTree(root: string, opts?: { extraIgnoreGlobs?: string[] }): DiscoveredTree {
  const ignoreRes: RegExp[] = [];
  for (const ignoreFile of [".gitignore", ".egmignore"]) {
    const ignorePath = path.join(root, ignoreFile);
    if (!existsSync(ignorePath)) continue;
    try {
      for (const line of readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
        const re = ignorePatternToRegExp(line);
        if (re) ignoreRes.push(re);
      }
    } catch {
      // Unreadable ignore file: proceed without its patterns.
    }
  }
  for (const extra of opts?.extraIgnoreGlobs ?? []) {
    const re = ignorePatternToRegExp(extra);
    if (re) ignoreRes.push(re);
  }

  const dirs = new Map<string, string[]>([["", []]]);
  const manifests: string[] = [];
  const queue: string[] = [""];
  while (queue.length > 0) {
    const rel = queue.shift() as string;
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue; // Unreadable directory: skip, do not fail the whole discovery.
    }
    const files = dirs.get(rel) ?? [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.isSymbolicLink()) continue; // Never follow links (infinite recursion guard).
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (dirMatchesIgnore(childRel, ignoreRes)) continue;
        if (!dirs.has(childRel)) {
          dirs.set(childRel, []);
          queue.push(childRel);
        }
      } else if (entry.isFile()) {
        files.push(entry.name);
        if (rel === "" && MANIFEST_FILES.has(entry.name)) manifests.push(entry.name);
      }
    }
    dirs.set(rel, files);
  }
  return { dirs, manifests };
}

// ---------------------------------------------------------------------------
// Verification command detection (upstream Step 0)
// ---------------------------------------------------------------------------

/** Upstream Step 0 priority: first matching manifest wins. */
export function detectVerificationCommand(root: string, manifestsSeen: string[]): string {
  const seen = new Set(manifestsSeen);
  if (seen.has("package.json")) {
    const lockPath = (name: string) => path.join(root, name);
    if (existsSync(lockPath("pnpm-lock.yaml"))) return "pnpm test";
    if (existsSync(lockPath("yarn.lock"))) return "yarn test";
    try {
      const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
        packageManager?: string;
      };
      if (typeof pkg.packageManager === "string") {
        if (pkg.packageManager.includes("pnpm")) return "pnpm test";
        if (pkg.packageManager.includes("yarn")) return "yarn test";
      }
    } catch {
      // Unreadable package.json: fall through to the npm default.
    }
    return "npm test";
  }
  if (seen.has("Cargo.toml")) return "cargo test";
  if (seen.has("go.mod")) return "go test ./...";
  if (seen.has("pyproject.toml") || seen.has("pytest.ini") || seen.has("setup.py")) return "pytest";
  if (seen.has("Makefile")) return "make test";
  if (seen.has("BUILD") || seen.has("BUILD.bazel")) return "bazel test ...";
  return "<test-command>";
}

// ---------------------------------------------------------------------------
// Bottom-up pruning (upstream Step 2 pass 3)
// ---------------------------------------------------------------------------

/** Upstream recognized source-code extensions (SKILL.md Step 2 list). */
const SOURCE_EXT_RE =
  /\.(c|cc|cpp|cxx|h|hh|hpp|rs|go|zig|lean|java|kt|scala|cs|fs|py|rb|php|lua|sh|bash|ts|tsx|js|jsx|mjs|cjs|swift|m|dart|sql|proto|graphql|gql|thrift|prisma|tf|hcl|cue)$/;

/** Test-only file patterns: `*_test.*`, `*Test.*`, `test_*.*`, `*.spec.*`. */
function isTestFile(name: string): boolean {
  return (
    /_test\.[^.]+$/.test(name) ||
    /Test\.[^.]+$/.test(name) ||
    /^test_[^.]*\.[^.]+$/.test(name) ||
    /\.spec\.[^.]+$/.test(name)
  );
}

function isTestishDirName(base: string): boolean {
  return base === "tests" || base === "testing" || base === "testdata";
}

function dirHasProductionSource(files: string[]): boolean {
  return files.some((f) => SOURCE_EXT_RE.test(f) && !isTestFile(f));
}

/**
 * Upstream bottom-up post-pruning: keep dirs containing production source
 * files, drop test-only dirs (named tests/testing/testdata, or containing only
 * test-shaped source files), drop dirs with no source files and no surviving
 * descendant, and keep ancestors of survivors. Returns relative paths.
 */
export function pruneTree(discovered: DiscoveredTree): string[] {
  const dirs = discovered.dirs;
  const names = [...dirs.keys()].filter((d) => d !== "");
  const byDepth = [...names].sort((a, b) => b.split("/").length - a.split("/").length);
  const survives = new Set<string>();
  for (const dir of byDepth) {
    const base = dir.split("/").pop() as string;
    const hasSource = !isTestishDirName(base) && dirHasProductionSource(dirs.get(dir) ?? []);
    const childSurvives = [...survives].some((s) => s.startsWith(`${dir}/`));
    if (hasSource || childSurvives) survives.add(dir);
  }
  return names.filter((d) => survives.has(d)).sort();
}

// ---------------------------------------------------------------------------
// Adaptive Depth Partitioning (upstream Step 3)
// ---------------------------------------------------------------------------

function depthOf(relPath: string): number {
  return relPath.split("/").length;
}

/** Deepest common ancestor of the given relative paths ("" when they are top-level siblings). */
function deepestCommonAncestor(paths: string[]): string {
  if (paths.length === 0) return "";
  let segments = paths[0].split("/");
  for (const p of paths.slice(1)) {
    const other = p.split("/");
    let i = 0;
    while (i < segments.length && i < other.length && segments[i] === other[i]) i++;
    segments = segments.slice(0, i);
    if (segments.length === 0) return "";
  }
  return segments.join("/");
}

/**
 * Upstream Adaptive Depth Partitioning: find a depth whose node count is 3-5;
 * <3 walks deeper (max depth 3); >5 groups the 3-4 largest branches (by nested
 * dir count) into partitions plus one fallback partition rooted at the
 * remaining branches' deepest common ancestor. Depth exhausted with <3 nodes
 * falls back to the immediate children of the root (or a single partition).
 */
export function partitionTree(dirs: string[]): string[] {
  let depth = 1;
  while (true) {
    const nodes = dirs.filter((d) => depthOf(d) === depth);
    if (nodes.length >= 3 && nodes.length <= 5) return nodes;
    if (nodes.length < 3) {
      if (depth < 3) {
        depth++;
        continue;
      }
      const children = dirs.filter((d) => depthOf(d) === 1);
      if (children.length > 0) return children;
      return dirs.length > 0 ? [dirs[0]] : [];
    }
    // >5 nodes at this depth: group by nested-directory count.
    const nestedCount = (d: string) => dirs.filter((x) => x.startsWith(`${d}/`)).length;
    const sorted = [...nodes].sort((a, b) => nestedCount(b) - nestedCount(a) || a.localeCompare(b));
    const largest = sorted.slice(0, 4);
    const rest = sorted.slice(4);
    if (rest.length === 0) return largest;
    return [...largest, deepestCommonAncestor(rest)];
  }
}

/**
 * Assign each pruned directory to its deepest containing partition, so an
 * ancestor fallback partition never steals dirs from nested selected ones.
 */
export function assignPartitionDirs(partitions: string[], pruned: string[]): Map<string, string[]> {
  const assigned = new Map<string, string[]>(partitions.map((p) => [p, []]));
  for (const dir of pruned) {
    const owners = partitions
      .filter((p) => p === "" || dir === p || dir.startsWith(`${p}/`))
      .sort((a, b) => depthOf(b) - depthOf(a) || b.length - a.length);
    const owner = owners[0];
    if (owner !== undefined) assigned.get(owner)?.push(dir);
  }
  return assigned;
}

// ---------------------------------------------------------------------------
// Worker return parsing/validation (vendored worker-return.schema.json)
// ---------------------------------------------------------------------------

/**
 * Robust JSON extraction: prefer a fenced ```json (or plain ```) block, then
 * the span from the first `{` to the last `}`. Returns undefined on failure.
 */
export function extractJson(text: string): unknown | undefined {
  const candidates: string[] = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1]);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next candidate shape.
    }
  }
  return undefined;
}

/** True when `target` is lexically inside `root` (or equal to it). */
function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** True for a relative path with no root prefix, drive letter, null byte, or `..` segment. */
export function isSafeRelativePath(raw: string): boolean {
  const candidate = raw.trim();
  if (!candidate || candidate.includes("\0")) return false;
  if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) return false;
  return candidate.split(/[\\/]+/).every((segment) => segment !== "..");
}

/**
 * Validate a parsed worker return against the vendored schema semantics:
 * object with a `subtree_index` array; each item requires `path` and
 * `summary` strings; optional `interface`/`invariants`/`side_effects` string
 * arrays. Nothing is coerced; wrong types are rejected, and paths must stay
 * relative to the target root (no absolute paths, no `..` segments).
 */
export function validateSubtreeIndex(parsed: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ["worker return must be a JSON object"] };
  }
  const index = (parsed as Record<string, unknown>).subtree_index;
  if (!Array.isArray(index)) {
    return { ok: false, errors: ["subtree_index must be an array"] };
  }
  index.forEach((item, i) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      errors.push(`subtree_index[${i}] must be an object`);
      return;
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== "string") {
      errors.push(`subtree_index[${i}].path must be a string`);
    } else if (!isSafeRelativePath(entry.path)) {
      errors.push(
        `subtree_index[${i}].path must be relative to the target root (no absolute path or '..')`,
      );
    }
    if (typeof entry.summary !== "string")
      errors.push(`subtree_index[${i}].summary must be a string`);
    for (const key of ["interface", "invariants", "side_effects"] as const) {
      const value = entry[key];
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        errors.push(`subtree_index[${i}].${key} must be an array of strings`);
      } else if (value.some((v) => typeof v !== "string")) {
        errors.push(`subtree_index[${i}].${key} must contain only strings`);
      }
    }
  });
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Roll-up helpers
// ---------------------------------------------------------------------------

export interface SubtreeEntry {
  path: string; // relative to the target root
  summary: string;
  interface: string[];
  invariants: string[];
  side_effects: string[];
  intermediate: boolean; // orchestrator-written blueprint (not worker Peanut output)
}

export const PLACEHOLDER_SUMMARY = "(Documentation failed / Subagent execution timeout)";

export function normalizeRelPath(raw: string, targetRoot: string): string | null {
  let candidate = raw.trim().replace(/\\/g, "/");
  const resolvedRoot = path.resolve(targetRoot);
  if (path.isAbsolute(candidate)) {
    const resolved = path.resolve(candidate);
    if (!isWithin(resolvedRoot, resolved)) return null;
    candidate = path.relative(resolvedRoot, resolved).split(path.sep).join("/");
  } else {
    candidate = candidate.replace(/^\.\//, "").replace(/\/+$/, "");
  }
  if (!isSafeRelativePath(candidate)) return null;
  if (!isWithin(resolvedRoot, path.resolve(resolvedRoot, candidate))) return null;
  return candidate === "." ? "" : candidate;
}

export function parentOf(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? "" : relPath.slice(0, idx);
}

function basenameOf(relPath: string): string {
  return relPath.split("/").pop() ?? relPath;
}

/** Directories strictly between the root and the partition roots. */
export function intermediateDirs(pruned: string[], partitions: string[]): string[] {
  return pruned.filter(
    (d) => d !== "" && !partitions.includes(d) && partitions.some((p) => p.startsWith(`${d}/`)),
  );
}

/** Deterministic Intermediate Blueprint content (upstream Step 5 pass 2). */
export function renderIntermediateBlueprint(
  dirRel: string,
  children: string[],
  entries: Map<string, SubtreeEntry>,
  targetFilename: string,
  targetRoot: string,
): string {
  const title = dirRel === "" ? basenameOf(path.resolve(targetRoot)) : basenameOf(dirRel);
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push("");
  lines.push("## Overview");
  lines.push(
    `Contract index for ${dirRel === "" ? "the repository root" : `\`${dirRel}\``}, rolled up from its documented subdirectories.`,
  );
  lines.push("");
  for (const child of children) {
    const entry = entries.get(child);
    if (entry) lines.push(`- ${entry.summary}`);
  }
  lines.push("");
  lines.push("## Subdirectories & Boundaries");
  lines.push("");
  for (const child of children) {
    const entry = entries.get(child);
    const summary = entry?.summary ?? PLACEHOLDER_SUMMARY;
    const contractFile = path.join(targetRoot, child, targetFilename);
    if (existsSync(contractFile)) {
      lines.push(
        `- ${basenameOf(child)}: [${basenameOf(child)}/${targetFilename}](./${basenameOf(child)}/${targetFilename}) - ${summary}`,
      );
    } else {
      lines.push(`- ${basenameOf(child)}: ${summary}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Final verification pass (upstream Step 5 pass 4, deterministic)
// ---------------------------------------------------------------------------

const README_LINK_RE = /\[[^\]]*\]\(([^)\s]+)\)/g;

function isPeanutDir(targetRoot: string, dirRel: string, discovered: DiscoveredTree): boolean {
  return dirHasProductionSource(discovered.dirs.get(dirRel) ?? []);
}

function sectionBody(content: string, headingRe: RegExp): string | null {
  const lines = content.split(/\r?\n/);
  let capture: string[] | null = null;
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      if (capture) return capture.join("\n").trim();
      capture = headingRe.test(heading[1]) ? [] : null;
    } else if (capture) {
      capture.push(line);
    }
  }
  return capture ? capture.join("\n").trim() : null;
}

/**
 * Deterministic upstream-mandated final verification over every contract file
 * written or corrected: required sections non-empty, all relative markdown
 * link targets exist on disk, and Verification sections mention the discovered
 * command (when one was found).
 */
export function verifyContractFiles(
  contractFiles: string[],
  targetRoot: string,
  discovered: DiscoveredTree,
  verificationCommand: string,
): string[] {
  const violations: string[] = [];
  const resolvedRoot = path.resolve(targetRoot);
  for (const file of contractFiles) {
    const relName = path.relative(targetRoot, file).split(path.sep).join("/");
    if (!isWithin(resolvedRoot, path.resolve(file))) {
      violations.push(`${relName}: contract file escapes the target root`);
      continue;
    }
    const dirRel = path.relative(targetRoot, path.dirname(file)).split(path.sep).join("/");
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      violations.push(
        `${relName}: contract file is missing (worker reported it but it does not exist)`,
      );
      continue;
    }
    if (content.trim().length === 0) {
      violations.push(`${relName}: contract file is empty`);
      continue;
    }
    const peanut = isPeanutDir(targetRoot, dirRel, discovered);
    if (peanut) {
      for (const heading of ["Interface", "Invariants", "Side Effects"]) {
        const body = sectionBody(content, new RegExp(`^${heading}$`, "i"));
        if (body === null) {
          violations.push(`${relName}: missing ${heading} section`);
        } else if (body.length === 0) {
          violations.push(`${relName}: ${heading} section is empty`);
        }
      }
      const verification = sectionBody(content, /^verification$/i);
      if (verification === null) {
        violations.push(`${relName}: missing Verification section`);
      } else if (
        verificationCommand !== "<test-command>" &&
        !verification.includes(verificationCommand)
      ) {
        violations.push(
          `${relName}: Verification section does not mention "${verificationCommand}"`,
        );
      }
    } else {
      const overview = sectionBody(content, /^overview$|^system overview$/i);
      if (overview === null || overview.length === 0) {
        violations.push(`${relName}: blueprint missing a non-empty Overview section`);
      }
      const subdirs = sectionBody(
        content,
        /^subdirectories(\s*&\s*(boundaries|system boundaries))?$/i,
      );
      if (subdirs === null || subdirs.length === 0) {
        violations.push(`${relName}: blueprint missing a non-empty Subdirectories section`);
      }
    }
    // Relative link resolution (upstream "Valid & Resolvable Links").
    for (const match of content.matchAll(README_LINK_RE)) {
      const target = match[1];
      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("#") ||
        target.startsWith("mailto:") ||
        target.startsWith("/") ||
        target.includes("${")
      ) {
        continue;
      }
      const withoutFragment = target.split("#")[0];
      if (!withoutFragment) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(withoutFragment);
      } catch {
        violations.push(`${relName}: malformed relative link "${target}"`);
        continue;
      }
      const resolved = path.resolve(path.dirname(file), decoded);
      if (!isWithin(resolvedRoot, path.resolve(resolved))) {
        violations.push(`${relName}: relative link "${target}" escapes the target tree`);
        continue;
      }
      let exists = false;
      try {
        exists = statSync(resolved).isFile() || statSync(resolved).isDirectory();
      } catch {
        exists = false;
      }
      if (!exists) {
        violations.push(`${relName}: broken relative link "${target}"`);
      }
    }
  }
  return violations;
}
