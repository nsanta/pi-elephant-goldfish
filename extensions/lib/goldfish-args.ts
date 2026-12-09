/**
 * `egm_goldfish` argument handling that must be unit-testable without the
 * host: `tools` normalisation and validation, the `maxToolCalls` default and
 * defensive re-check, the child's argv, the tool-call marker the guard writes
 * to the child's stderr, and the reviewer label the report and the tool
 * result share.
 *
 * Imports node built-ins only (plus the package root from paths.ts), so the
 * tests for it run with no `pi` binary. It is the single source of the allowed
 * tool names, the default tool list and the default cap.
 */
import path from "node:path";
import { PACKAGE_ROOT } from "./paths.ts";

/** The only tool names a Goldfish child may receive. */
export const ALLOWED_TOOLS = ["read", "grep", "find", "ls"] as const;

/** Tool list every Goldfish child gets when the caller does not narrow it. */
export const DEFAULT_TOOLS: string = ALLOWED_TOOLS.join(",");

/** Runaway guard, per child: once this many tool calls ran, the rest are refused. */
export const DEFAULT_MAX_TOOL_CALLS = 40;

/** Guard extension loaded into each child with `-e`; registers the cap flag. */
export const GUARD_EXTENSION_PATH: string = path.join(
  PACKAGE_ROOT,
  "extensions",
  "lib",
  "goldfish-guard.ts",
);

/** CLI flag the guard registers; the parent passes the validated cap with it. */
export const GUARD_CAP_FLAG = "egm-goldfish-max-tool-calls";

/** Marker prefix; one line per handled tool call on the child's stderr. */
const MARKER_PREFIX = "[egm-goldfish] tool calls: ";

export interface NormalizedToolArgs {
  /** Validated `--tools` value, comma-separated. */
  tools: string;
  /** Validated cap (integer >= 1). */
  maxToolCalls: number;
}

/**
 * Normalise and validate the `tools` argument: absent -> the default list;
 * otherwise split on commas, trim, drop empty items and duplicates (first
 * occurrence wins). Every remaining name must be one of ALLOWED_TOOLS.
 */
export function normalizeTools(tools: string | undefined): string {
  if (tools === undefined) return DEFAULT_TOOLS;
  const names: string[] = [];
  for (const raw of tools.split(",")) {
    const name = raw.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  const unknown = names.filter((name) => !ALLOWED_TOOLS.includes(name as never));
  if (names.length === 0 || unknown.length > 0) {
    const problem = names.length === 0 ? "is empty" : `names unknown tool(s) ${unknown.join(", ")}`;
    throw new Error(
      `Invalid egm_goldfish tools "${tools}": it ${problem}. Allowed names: ${ALLOWED_TOOLS.join(", ")}.`,
    );
  }
  return names.join(",");
}

/**
 * Defensive re-check of `maxToolCalls`; the schema rejects anything else
 * before `execute` runs, so this only fires on a host mismatch.
 */
export function validateMaxToolCalls(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_TOOL_CALLS;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `Invalid egm_goldfish maxToolCalls ${String(value)}: expected an integer >= 1 (default ${DEFAULT_MAX_TOOL_CALLS}).`,
    );
  }
  return value;
}

/** Both arguments, validated. Call this before resolving any reviewer. */
export function resolveToolArgs(params: {
  tools?: string;
  maxToolCalls?: number;
}): NormalizedToolArgs {
  return {
    tools: normalizeTools(params.tools),
    maxToolCalls: validateMaxToolCalls(params.maxToolCalls),
  };
}

/**
 * The guard/tool argv items both child argv shapes share: the validated
 * `--tools` list, the guard extension and its cap flag. `buildChildArgs` wraps
 * them in the pinned text-mode shape; `buildReviewerArgv` (child-events.ts)
 * composes them onto the JSON-mode argv the runner spawns.
 */
export function childToolItems(args: NormalizedToolArgs): string[] {
  return [
    "--tools",
    args.tools,
    "-e",
    GUARD_EXTENSION_PATH,
    `--${GUARD_CAP_FLAG}`,
    String(args.maxToolCalls),
  ];
}

/**
 * argv for one reviewer child in text mode (`--print --no-session --tools
 * <list>`, argv array, no shell), the guard extension and its cap flag, then
 * the prompt. The runner spawns the JSON-mode composition of the same items
 * (`buildReviewerArgv` in child-events.ts); this pinned shape stays the
 * baseline the unit tests hold the tool items to.
 */
export function buildChildArgs(args: NormalizedToolArgs, prompt: string): string[] {
  return ["--print", "--no-session", ...childToolItems(args), prompt];
}

export interface ToolCallCount {
  /** Executed tool calls, or null when no marker arrived (unknown, not zero). */
  toolCalls: number | null;
  /** Whether the last marker says the cap has been reached. */
  capReached: boolean;
}

const MARKER_PATTERN = /^\[egm-goldfish\] tool calls: (\d+), cap reached: (true|false)$/;

/** Marker line the guard writes after each handled tool call. */
export function formatMarker(toolCalls: number, capReached: boolean): string {
  return `${MARKER_PREFIX}${toolCalls}, cap reached: ${capReached}`;
}

/**
 * The last well-formed marker line in `text`. Lines are matched on the
 * accumulated stderr, so a marker split across two pipe reads is still found.
 */
export function readMarker(text: string): ToolCallCount {
  let result: ToolCallCount = { toolCalls: null, capReached: false };
  for (const line of text.split("\n")) {
    const match = MARKER_PATTERN.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    const toolCalls = Number(match[1]);
    const capReached = match[2] === "true";
    if (Number.isSafeInteger(toolCalls)) result = { toolCalls, capReached };
  }
  return result;
}

/**
 * The stderr text kept for the report: the marker lines removed, so they
 * never appear under `(stderr tail)`.
 */
export function stripMarkerLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !MARKER_PATTERN.test(line.replace(/\r$/, "")))
    .join("\n");
}

/**
 * `<reviewer> (<status>[, <n> tool calls][, cap reached][, <extra>])`, shared
 * by the report lines. `extra` (e.g. the rate-limit retry note) is appended
 * inside the parentheses when given.
 */
export function formatReviewerLabel(
  reviewer: string,
  status: string,
  count: ToolCallCount,
  extra = "",
): string {
  const parts = [status];
  if (count.toolCalls !== null) parts.push(`${count.toolCalls} tool calls`);
  if (count.capReached) parts.push("cap reached");
  if (extra) parts.push(extra);
  return `${reviewer} (${parts.join(", ")})`;
}
