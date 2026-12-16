/**
 * EGM artifact directory configuration and Goldfish child-process env knobs.
 *
 * Resolution order for the artifact directory:
 *   1. `EGM_ARTIFACT_DIR` environment variable
 *   2. A `EGM artifact directory: <path>` line (case-insensitive key) in
 *      `<workspaceRoot>/AGENTS.md`, then `<workspaceRoot>/CLAUDE.md`
 *   3. Default `.` — resolved against the workspace root
 *
 * Resolution order for the artifact layout (see `resolveArtifactLayout`):
 *   1. `EGM_ARTIFACT_LAYOUT` environment variable
 *   2. A `EGM artifact layout: flat|structured` line in `AGENTS.md`, then
 *      `CLAUDE.md`
 *   3. Default `structured` — artifacts under `<artifact-dir>/egm/<slug>/`
 *
 * Unrecognized layout values are skipped (the next candidate decides), so a
 * typo can never disable an explicit `flat` marker further down the chain.
 *
 * Relative values always resolve against the workspace root. The directory is
 * created (recursively) if missing.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const ARTIFACT_MARKER = /^EGM artifact directory:\s*(.+)$/im;
const LAYOUT_MARKER = /^EGM artifact layout:\s*(\S+)\s*$/im;
const MARKER_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const DEFAULT_TIMEOUT_MS = 900_000;
const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;
const EGM_TREE_ROOT = "egm";
const BOOTSTRAP_TREE_DIR = "bootstrap";
const DEFAULT_SLUG = "design";
const MAX_SLUG_LENGTH = 64;

function firstMarkerValue(workspaceRoot: string, marker: RegExp): string | undefined {
  for (const markerFile of MARKER_FILES) {
    const markerPath = path.join(workspaceRoot, markerFile);
    if (!existsSync(markerPath)) {
      continue;
    }
    try {
      const contents = readFileSync(markerPath, "utf8");
      const match = contents.match(marker);
      if (match?.[1]?.trim()) {
        return match[1].trim();
      }
    } catch {
      // Unreadable marker file: fall through to the next candidate.
    }
  }
  return undefined;
}

/** True when `target` is lexically inside `root` (or equal to it). */
function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks in the deepest existing ancestor of `target`, keeping the
 * not-yet-created tail. Lets containment checks run before mkdir/write.
 */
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

function isRealPathWithin(root: string, target: string): boolean {
  let realRoot = path.resolve(root);
  try {
    realRoot = realpathSync(realRoot);
  } catch {
    // Workspace root missing: fall back to the lexical root.
  }
  return isWithin(realRoot, realpathDeepestAncestor(target));
}

interface ConfiguredArtifactDir {
  raw: string;
  /** True for EGM_ARTIFACT_DIR (operator-controlled); false for AGENTS.md/CLAUDE.md markers (project text). */
  trusted: boolean;
}

function readConfiguredArtifactDir(workspaceRoot: string): ConfiguredArtifactDir | undefined {
  const envValue = process.env.EGM_ARTIFACT_DIR?.trim();
  if (envValue) {
    return { raw: envValue, trusted: true };
  }
  const marker = firstMarkerValue(workspaceRoot, ARTIFACT_MARKER);
  return marker ? { raw: marker, trusted: false } : undefined;
}

/** Resolve (and create, if missing) the artifact directory for a workspace. */
export function resolveArtifactDir(workspaceRoot: string): string {
  const configured = readConfiguredArtifactDir(workspaceRoot);
  const raw = configured?.raw ?? ".";
  const dir = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceRoot, raw);
  if (configured && !configured.trusted && !isRealPathWithin(workspaceRoot, dir)) {
    throw new Error(
      `Invalid EGM artifact directory "${raw}": the AGENTS.md/CLAUDE.md marker must stay inside the workspace (${workspaceRoot}).`,
    );
  }
  mkdirSync(dir, { recursive: true });
  if (configured && !configured.trusted && !isRealPathWithin(workspaceRoot, dir)) {
    throw new Error(
      `Invalid EGM artifact directory "${raw}": the resolved path escapes the workspace (${workspaceRoot}).`,
    );
  }
  return dir;
}

/** Validate an artifact file name: a single safe basename, never `.` or `..`. */
function safeArtifactName(raw: string): string {
  const name = path.basename(raw);
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    throw new Error(`Invalid artifact file name: ${JSON.stringify(raw)}`);
  }
  return name;
}

/** How EGM arranges artifacts inside the artifact directory. */
export type ArtifactLayout = "flat" | "structured";

/** Which lifecycle a resolved artifact belongs to. */
export type ArtifactKind = "feature" | "bootstrap";

/**
 * Resolve the artifact layout: `EGM_ARTIFACT_LAYOUT`, then a
 * `EGM artifact layout:` marker line, then the default `structured`.
 * Unrecognized values are skipped so the next candidate decides.
 */
export function resolveArtifactLayout(workspaceRoot: string): ArtifactLayout {
  const candidates = [
    process.env.EGM_ARTIFACT_LAYOUT?.trim().toLowerCase(),
    firstMarkerValue(workspaceRoot, LAYOUT_MARKER)?.toLowerCase(),
  ];
  for (const candidate of candidates) {
    if (candidate === "flat") {
      return "flat";
    }
    if (candidate === "structured") {
      return "structured";
    }
  }
  return "structured";
}

/**
 * Normalize a feature slug to a filesystem-safe kebab-case directory name:
 * lowercase ASCII alphanumerics, separator runs collapsed to single dashes,
 * capped at 64 characters, never empty (falls back to `"design"`).
 */
export function normalizeFeatureSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return slug || DEFAULT_SLUG;
}

export interface ArtifactPathOptions {
  /** Artifact file name (any directory part is dropped). */
  name: string;
  /** Feature slug; used as the directory name in structured mode. */
  slug?: string;
  /** Lifecycle kind; `bootstrap` ignores the slug and uses a fixed directory. */
  kind?: ArtifactKind;
}

/**
 * Pick `<base>.md`, then `<base>-2.md`, `-3.md`, ... inside `dir`, so parallel
 * or repeated runs never overwrite an existing report. The requested file
 * name's extension is normalized to lowercase `.md` (a missing extension is
 * treated as `.md`); existence checks are exact.
 */
export function nextAvailableReportPath(dir: string, fileName: string): string {
  const ext = ".md";
  const safeName = safeArtifactName(fileName);
  const base = safeName.toLowerCase().endsWith(ext) ? safeName.slice(0, -ext.length) : safeName;
  let candidate = path.join(dir, `${base}${ext}`);
  let counter = 2;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${counter}${ext}`);
    counter += 1;
  }
  return candidate;
}

/**
 * Resolve (and create, if missing) the full artifact file path for one
 * artifact. Structured layout: `<artifact-dir>/egm/<slug>/<name>` (or
 * `<artifact-dir>/egm/bootstrap/<name>`). Flat layout: legacy
 * `<artifact-dir>/<name>`.
 */
export function resolveArtifactPath(
  workspaceRoot: string,
  options: ArtifactPathOptions,
): string {
  const artifactDir = resolveArtifactDir(workspaceRoot);
  const name = safeArtifactName(options.name);
  if (resolveArtifactLayout(workspaceRoot) === "flat") {
    return path.join(artifactDir, name);
  }
  const leaf =
    options.kind === "bootstrap" ? BOOTSTRAP_TREE_DIR : normalizeFeatureSlug(options.slug ?? "");
  const dir = path.join(artifactDir, EGM_TREE_ROOT, leaf);
  mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

/** Goldfish child timeout in ms (`EGM_GOLDFISH_TIMEOUT_MS`, default 900000, clamped >= 1). */
export function getGoldfishTimeoutMs(): number {
  const raw = Number(process.env.EGM_GOLDFISH_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.max(1, Math.floor(raw));
}

/** Max simultaneous Goldfish children (`EGM_GOLDFISH_MAX_CONCURRENT`, default 3, clamped >= 1). */
export function getGoldfishMaxConcurrent(): number {
  const raw = Number(process.env.EGM_GOLDFISH_MAX_CONCURRENT);
  if (!Number.isFinite(raw) || raw < 1) {
    return DEFAULT_MAX_CONCURRENT;
  }
  return Math.max(1, Math.floor(raw));
}

/** Wait before a Goldfish reviewer retry in ms (`EGM_GOLDFISH_RETRY_BACKOFF_MS`, default 30000, clamped >= 1). */
export function getGoldfishRetryBackoffMs(): number {
  const raw = Number(process.env.EGM_GOLDFISH_RETRY_BACKOFF_MS);
  if (!Number.isFinite(raw) || raw < 1) {
    return DEFAULT_RETRY_BACKOFF_MS;
  }
  return Math.max(1, Math.floor(raw));
}
