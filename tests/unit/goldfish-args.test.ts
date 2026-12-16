/**
 * Unit tests for goldfish-args.ts: `tools` normalisation and validation, the
 * `maxToolCalls` default and defensive re-check, the child argv, the tool-call
 * marker and the reviewer label.
 *
 * The module imports node built-ins only, so this file runs with no `pi`
 * binary on PATH.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_TOOLS,
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_TOOLS,
  GUARD_CAP_FLAG,
  GUARD_EXTENSION_PATH,
  buildChildArgs,
  formatReviewerLabel,
  formatMarker,
  normalizeTools,
  readMarker,
  resolveToolArgs,
  stripMarkerLines,
  validateMaxToolCalls,
} from "../../extensions/lib/goldfish-args.ts";
import { PACKAGE_ROOT } from "../../extensions/lib/paths.ts";

const ALLOWED = ALLOWED_TOOLS.join(", ");

// ---------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------

describe("normalizeTools", () => {
  it("absent -> the default list read,grep,find,ls", () => {
    expect(normalizeTools(undefined)).toBe("read,grep,find,ls");
    expect(DEFAULT_TOOLS).toBe("read,grep,find,ls");
  });

  it("a single name", () => {
    expect(normalizeTools("read")).toBe("read");
  });

  it("duplicates, whitespace and empty items are dropped (first occurrence wins)", () => {
    expect(normalizeTools(" read , grep,,read,  ls ,")).toBe("read,grep,ls");
    expect(normalizeTools("find,find,find")).toBe("find");
  });

  it("an unknown name is rejected, naming the input and the allowed names", () => {
    expect(() => normalizeTools("read,rid")).toThrow(/"read,rid"/);
    expect(() => normalizeTools("read,rid")).toThrow(new RegExp(ALLOWED));
  });

  it("bash is rejected", () => {
    expect(() => normalizeTools("read,bash")).toThrow(/bash/);
    expect(() => normalizeTools("read,bash")).toThrow(/read, grep, find, ls/);
  });

  it("write is rejected", () => {
    expect(() => normalizeTools("write")).toThrow(/"write"/);
    expect(() => normalizeTools("write")).toThrow(new RegExp(ALLOWED));
  });

  it("names are case-sensitive", () => {
    expect(() => normalizeTools("READ")).toThrow(/"READ"/);
  });

  it.each(["", "  ", ",,,", " , ,"])("empty after normalising (%j) is rejected", (input) => {
    expect(() => normalizeTools(input)).toThrow(`Invalid egm_goldfish tools "${input}"`);
    expect(() => normalizeTools(input)).toThrow(/is empty/);
    expect(() => normalizeTools(input)).toThrow(new RegExp(ALLOWED));
  });
});

// ---------------------------------------------------------------------------
// maxToolCalls
// ---------------------------------------------------------------------------

describe("validateMaxToolCalls", () => {
  it("absent -> the default 40", () => {
    expect(validateMaxToolCalls(undefined)).toBe(40);
    expect(DEFAULT_MAX_TOOL_CALLS).toBe(40);
  });

  it("an integer >= 1 is kept", () => {
    expect(validateMaxToolCalls(1)).toBe(1);
    expect(validateMaxToolCalls(7)).toBe(7);
  });

  it("rejects a value below 1, naming the received value", () => {
    for (const value of [0, -1, -40]) {
      expect(() => validateMaxToolCalls(value)).toThrow(new RegExp(String(value)));
      expect(() => validateMaxToolCalls(value)).toThrow(/integer >= 1/);
    }
  });

  it("rejects a non-integer, naming the received value", () => {
    for (const value of [2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateMaxToolCalls(value)).toThrow(new RegExp(String(value)));
    }
  });
});

describe("resolveToolArgs", () => {
  it("applies both defaults", () => {
    expect(resolveToolArgs({})).toEqual({ tools: "read,grep,find,ls", maxToolCalls: 40 });
  });

  it("keeps valid values", () => {
    expect(resolveToolArgs({ tools: "ls,read", maxToolCalls: 3 })).toEqual({
      tools: "ls,read",
      maxToolCalls: 3,
    });
  });
});

// ---------------------------------------------------------------------------
// argv mapping (raw arguments through the same path the tool uses)
// ---------------------------------------------------------------------------

describe("buildChildArgs", () => {
  const PROMPT = "You are a Goldfish reviewer subagent: ...";

  function childArgs(raw: { tools?: string; maxToolCalls?: number }): string[] {
    return buildChildArgs(resolveToolArgs(raw), PROMPT);
  }

  it("tools absent -> --tools read,grep,find,ls, with the default cap 40", () => {
    const argv = childArgs({});
    expect(argv.slice(0, 4)).toEqual(["--print", "--no-session", "--tools", "read,grep,find,ls"]);
    expect(argv[argv.indexOf(`--${GUARD_CAP_FLAG}`) + 1]).toBe("40");
  });

  it("starts with --print, --no-session and ends with the prompt", () => {
    for (const raw of [{}, { tools: " read ,, read ", maxToolCalls: 2 }]) {
      const argv = childArgs(raw);
      expect(argv.slice(0, 2)).toEqual(["--print", "--no-session"]);
      expect(argv.at(-1)).toBe(PROMPT);
      expect(argv.filter((item) => item === PROMPT)).toHaveLength(1);
    }
  });

  it("carries -e followed by an absolute .ts path of this package", () => {
    const argv = childArgs({});
    const guardPath = argv[argv.indexOf("-e") + 1];
    expect(path.isAbsolute(guardPath)).toBe(true);
    expect(guardPath.endsWith(".ts")).toBe(true);
    expect(guardPath.startsWith(PACKAGE_ROOT + path.sep)).toBe(true);
    expect(guardPath).toBe(GUARD_EXTENSION_PATH);
  });

  it("carries the guard's flag followed by the cap", () => {
    const argv = childArgs({ maxToolCalls: 5 });
    const flagIndex = argv.indexOf(`--${GUARD_CAP_FLAG}`);
    expect(flagIndex).toBeGreaterThan(argv.indexOf("-e"));
    expect(argv[flagIndex + 1]).toBe("5");
  });

  it("a narrower, unnormalised list -> the normalised subset", () => {
    const argv = childArgs({ tools: " read , grep,,read " });
    expect(argv.slice(2, 4)).toEqual(["--tools", "read,grep"]);
    expect(argv).toHaveLength(9);
  });

  it("the full order is --print, --no-session, --tools, -e, the cap flag, the prompt", () => {
    expect(childArgs({ tools: "ls", maxToolCalls: 1 })).toEqual([
      "--print",
      "--no-session",
      "--tools",
      "ls",
      "-e",
      GUARD_EXTENSION_PATH,
      `--${GUARD_CAP_FLAG}`,
      "1",
      PROMPT,
    ]);
  });
});

// ---------------------------------------------------------------------------
// marker
// ---------------------------------------------------------------------------

describe("readMarker", () => {
  it("no marker -> unknown count, cap not reached", () => {
    expect(readMarker("")).toEqual({ toolCalls: null, capReached: false });
    expect(readMarker("some extension warning\n")).toEqual({ toolCalls: null, capReached: false });
  });

  it("one marker", () => {
    expect(readMarker(formatMarker(3, false) + "\n")).toEqual({ toolCalls: 3, capReached: false });
  });

  it("several markers -> the last wins", () => {
    const text = [formatMarker(1, false), formatMarker(2, false), formatMarker(3, false)].join(
      "\n",
    );
    expect(readMarker(text)).toEqual({ toolCalls: 3, capReached: false });
  });

  it("a marker split across two pipe reads in the accumulated text", () => {
    const first = "noise\n[egm-goldfish] tool ca";
    const second = "lls: 12, cap reached: false\nmore noise";
    expect(readMarker(first + second)).toEqual({ toolCalls: 12, capReached: false });
  });

  it("reports the cap from the last marker", () => {
    const text = `${formatMarker(40, true)}\n${formatMarker(40, true)}\n`;
    expect(readMarker(text)).toEqual({ toolCalls: 40, capReached: true });
  });

  it("a malformed line is ignored", () => {
    const malformed = [
      "[egm-goldfish] tool calls: x, cap reached: false",
      "[egm-goldfish] tool calls: 5, cap reached: maybe",
      "[egm-goldfish] tool calls: -1, cap reached: false",
      "tool calls: 7, cap reached: false",
    ].join("\n");
    expect(readMarker(malformed)).toEqual({ toolCalls: null, capReached: false });
  });

  it("a malformed line after a well-formed one leaves the well-formed one", () => {
    const text = `${formatMarker(4, false)}\n[egm-goldfish] tool calls: x, cap reached: false\n`;
    expect(readMarker(text)).toEqual({ toolCalls: 4, capReached: false });
  });

  it("tolerates CRLF line endings", () => {
    expect(readMarker(formatMarker(2, false) + "\r\n")).toEqual({
      toolCalls: 2,
      capReached: false,
    });
  });
});

describe("stripMarkerLines", () => {
  it("removes marker lines and keeps the rest", () => {
    const text = `before\n${formatMarker(1, false)}\nmiddle\n${formatMarker(2, false)}\nafter\n`;
    expect(stripMarkerLines(text)).toBe("before\nmiddle\nafter\n");
  });

  it("leaves text without markers alone", () => {
    expect(stripMarkerLines("plain\n")).toBe("plain\n");
  });
});

// ---------------------------------------------------------------------------
// label
// ---------------------------------------------------------------------------

describe("formatReviewerLabel", () => {
  it("status alone when the count is unknown (ok and error)", () => {
    expect(formatReviewerLabel("zoom_out", "ok", { toolCalls: null, capReached: false })).toBe(
      "zoom_out (ok)",
    );
    expect(formatReviewerLabel("zoom_out", "error", { toolCalls: null, capReached: false })).toBe(
      "zoom_out (error)",
    );
  });

  it("status with count", () => {
    expect(formatReviewerLabel("zoom_out", "ok", { toolCalls: 27, capReached: false })).toBe(
      "zoom_out (ok, 27 tool calls)",
    );
    expect(formatReviewerLabel("zoom_out", "timeout", { toolCalls: 9, capReached: false })).toBe(
      "zoom_out (timeout, 9 tool calls)",
    );
  });

  it("status with count and cap reached", () => {
    expect(formatReviewerLabel("zoom_out", "ok", { toolCalls: 40, capReached: true })).toBe(
      "zoom_out (ok, 40 tool calls, cap reached)",
    );
  });
});
