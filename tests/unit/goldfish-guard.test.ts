/**
 * Unit tests for goldfish-guard.ts, the tool-call guard `egm_goldfish` loads
 * into each reviewer child.
 *
 * The guard imports host packages as types only, so its default export can be
 * driven here with a fake extension API object that records registrations.
 * stderr writes are captured by swapping `process.stderr.write`, never printed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import goldfishGuard from "../../extensions/lib/goldfish-guard.ts";
import { GUARD_CAP_FLAG, readMarker } from "../../extensions/lib/goldfish-args.ts";

type ToolCallHandler = (event: unknown, ctx: unknown) => unknown;

interface FakeApi {
  flags: Map<string, unknown>;
  handlers: Map<string, ToolCallHandler[]>;
  tools: unknown[];
  commands: unknown[];
  shortcuts: unknown[];
  registerFlag(name: string, options: unknown): void;
  getFlag(name: string): unknown;
  registerTool(tool: unknown): void;
  registerCommand(name: string, options: unknown): void;
  registerShortcut(key: string, options: unknown): void;
  on(event: string, handler: ToolCallHandler): void;
}

function makeApi(flagValue: unknown): FakeApi {
  const api: FakeApi = {
    flags: new Map(),
    handlers: new Map(),
    tools: [],
    commands: [],
    shortcuts: [],
    registerFlag(name, options) {
      api.flags.set(name, options);
    },
    getFlag(name) {
      return api.flags.has(name) ? flagValue : undefined;
    },
    registerTool(tool) {
      api.tools.push(tool);
    },
    registerCommand(name, options) {
      api.commands.push({ name, options });
    },
    registerShortcut(key, options) {
      api.shortcuts.push({ key, options });
    },
    on(event, handler) {
      api.handlers.set(event, [...(api.handlers.get(event) ?? []), handler]);
    },
  };
  return api;
}

/** Drive the guard once with a fake API; returns the single tool_call handler. */
function loadGuard(flagValue: unknown): { api: FakeApi; toolCall: ToolCallHandler } {
  const api = makeApi(flagValue);
  goldfishGuard(api as never);
  const handlers = api.handlers.get("tool_call") ?? [];
  expect(handlers).toHaveLength(1);
  return { api, toolCall: handlers[0]! };
}

let stderrChunks: string[];
let originalWrite: typeof process.stderr.write;

beforeEach(() => {
  stderrChunks = [];
  originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = originalWrite;
});

describe("goldfish guard (fake extension API)", () => {
  it("registers one string flag and one tool_call handler, nothing else", () => {
    const { api } = loadGuard("3");
    expect([...api.flags.keys()]).toEqual([GUARD_CAP_FLAG]);
    expect(api.flags.get(GUARD_CAP_FLAG)).toMatchObject({ type: "string" });
    expect([...api.handlers.keys()]).toEqual(["tool_call"]);
    expect(api.tools).toEqual([]);
    expect(api.commands).toEqual([]);
    expect(api.shortcuts).toEqual([]);
  });

  it("the first `cap` calls pass and each writes a marker; the next is refused with a reason", () => {
    const cap = 3;
    const { toolCall } = loadGuard(String(cap));
    for (let call = 1; call <= cap; call++) {
      expect(toolCall({ toolName: "read" }, {})).toBeUndefined();
      const markers = stderrChunks.filter((line) => line.startsWith("[egm-goldfish]"));
      expect(markers).toHaveLength(call);
      expect(readMarker(markers.at(-1)!)).toEqual({
        toolCalls: call,
        capReached: call === cap,
      });
    }

    const refused = toolCall({ toolName: "read" }, {}) as { block?: boolean; reason?: string };
    expect(refused.block).toBe(true);
    expect(typeof refused.reason).toBe("string");
    expect(refused.reason?.length ?? 0).toBeGreaterThan(0);
  });

  it("a refused call does not change the count", () => {
    const { toolCall } = loadGuard("2");
    toolCall({}, {});
    toolCall({}, {});
    toolCall({}, {});
    toolCall({}, {});
    const markers = stderrChunks.join("");
    expect(readMarker(markers)).toEqual({ toolCalls: 2, capReached: true });
    expect(markers.trim().split("\n")).toHaveLength(4);
  });

  it("the marker is understood by the argument module's marker reader", () => {
    const { toolCall } = loadGuard("5");
    toolCall({}, {});
    toolCall({}, {});
    toolCall({}, {});
    const count = readMarker(stderrChunks.join(""));
    expect(count).toEqual({ toolCalls: 3, capReached: false });
  });

  it("a missing flag value: counts and reports, never blocks", () => {
    const { toolCall } = loadGuard(undefined);
    for (let call = 1; call <= 50; call++) {
      expect(toolCall({}, {})).toBeUndefined();
    }
    expect(readMarker(stderrChunks.join(""))).toEqual({ toolCalls: 50, capReached: false });
  });

  it("a non-numeric flag value: counts and reports, never blocks", () => {
    const { toolCall } = loadGuard("many");
    for (let call = 1; call <= 50; call++) {
      expect(toolCall({}, {})).toBeUndefined();
    }
    expect(readMarker(stderrChunks.join(""))).toEqual({ toolCalls: 50, capReached: false });
  });

  it("a flag value below 1: counts and reports, never blocks", () => {
    const { toolCall } = loadGuard("0");
    for (let call = 1; call <= 50; call++) {
      expect(toolCall({}, {})).toBeUndefined();
    }
    expect(readMarker(stderrChunks.join(""))).toEqual({ toolCalls: 50, capReached: false });
  });

  it("never throws", () => {
    const { toolCall } = loadGuard("1");
    expect(() => toolCall({}, {})).not.toThrow();
    expect(() => toolCall({}, {})).not.toThrow();
  });

  it("writes nothing to stdout and no marker reaches the findings", () => {
    const { toolCall } = loadGuard("1");
    const chunks: string[] = [];
    const originalOut = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      toolCall({}, {});
      toolCall({}, {});
    } finally {
      process.stdout.write = originalOut;
    }
    expect(chunks).toEqual([]);
  });

  it("the block reason names the budget, the stop and the findings format, with no path", () => {
    const { toolCall } = loadGuard("1");
    toolCall({}, {});
    const refused = toolCall({}, {}) as { reason: string };
    expect(refused.reason).toMatch(/budget/i);
    expect(refused.reason).toMatch(/no further tool call will run/i);
    expect(refused.reason).toMatch(/findings/i);
    expect(refused.reason).toMatch(/No findings\./);
    expect(refused.reason).not.toMatch(/\/|\.\//);
  });
});
