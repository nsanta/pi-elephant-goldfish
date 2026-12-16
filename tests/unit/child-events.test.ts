/**
 * Pure reader for a `pi --mode json --no-session` child's event stream
 * (`extensions/lib/child-events.ts`): the pinned argv, text extraction, usage
 * summed per answering model, status mapping, the `Usage:` line and the
 * runner's text rule. The module imports only node builtins, so this file runs
 * without a pi install.
 */
import { describe, expect, it } from "vitest";

import {
  buildReviewerArgv,
  childStatus,
  childText,
  childUsage,
  formatUsageLine,
  parseChildStream,
  settleChild,
  usageByModel,
} from "../../extensions/lib/child-events.ts";
import { GUARD_EXTENSION_PATH } from "../../extensions/lib/goldfish-args.ts";

const USAGE = {
  input: 100,
  output: 20,
  cacheRead: 1000,
  cacheWrite: 0,
  totalTokens: 1120,
  cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
};

/** One `message_end` record for an assistant message, as JSON mode writes it. */
function assistantEnd(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "zai",
      model: "glm-5.4",
      content: [{ type: "text", text: "No findings." }],
      usage: USAGE,
      stopReason: "stop",
      ...overrides,
    },
  })}\n`;
}

const SESSION_HEADER = `${JSON.stringify({
  type: "session",
  version: 3,
  id: "uuid",
  cwd: "/repo",
})}\n`;

describe("buildReviewerArgv", () => {
  it("pins the JSON-mode, session-free, read-only child argv", () => {
    expect(buildReviewerArgv("<prompt>")).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--tools",
      "read,grep,find,ls",
      "<prompt>",
    ]);
  });

  it("composes the validated tool subset, the guard extension and its cap flag onto the argv", () => {
    expect(buildReviewerArgv("<prompt>", { tools: "read,find", maxToolCalls: 12 })).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--tools",
      "read,find",
      "-e",
      GUARD_EXTENSION_PATH,
      "--egm-goldfish-max-tool-calls",
      "12",
      "<prompt>",
    ]);
    expect(GUARD_EXTENSION_PATH.endsWith("extensions/lib/goldfish-guard.ts")).toBe(true);
  });

  it("appends `--thinking <level>` before the prompt when thinking is set", () => {
    expect(buildReviewerArgv("<prompt>", undefined, { thinking: "low" })).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--tools",
      "read,grep,find,ls",
      "--thinking",
      "low",
      "<prompt>",
    ]);
  });

  it("appends `--model <value>` before the prompt when model is set", () => {
    expect(buildReviewerArgv("<prompt>", undefined, { model: "provider/id" })).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--tools",
      "read,grep,find,ls",
      "--model",
      "provider/id",
      "<prompt>",
    ]);
  });

  it("puts the tool items first, then `--thinking`, then `--model`, prompt last", () => {
    expect(
      buildReviewerArgv(
        "<prompt>",
        { tools: "read,find", maxToolCalls: 12 },
        {
          thinking: "high",
          model: "provider/id",
        },
      ),
    ).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--tools",
      "read,find",
      "-e",
      GUARD_EXTENSION_PATH,
      "--egm-goldfish-max-tool-calls",
      "12",
      "--thinking",
      "high",
      "--model",
      "provider/id",
      "<prompt>",
    ]);
  });

  it("treats no model and an empty model as absent (execute trims first)", () => {
    for (const model of [undefined, ""]) {
      expect(buildReviewerArgv("<prompt>", undefined, { thinking: undefined, model })).toEqual([
        "--mode",
        "json",
        "--no-session",
        "--tools",
        "read,grep,find,ls",
        "<prompt>",
      ]);
    }
  });
});

describe("childText", () => {
  it("joins the text blocks of the last assistant message, each followed by a newline", () => {
    const stream = [
      SESSION_HEADER,
      assistantEnd(),
      assistantEnd({
        content: [
          { type: "thinking", thinking: "not output" },
          { type: "text", text: "Severity: Major" },
          { type: "toolCall", id: "c1", name: "read", arguments: {} },
          { type: "text", text: "Scope: 1-2" },
        ],
        stopReason: "toolUse",
      }),
      assistantEnd({ content: [{ type: "text", text: "Final answer" }] }),
    ].join("");
    expect(childText(stream)).toBe("Final answer\n");
  });

  it("is empty with no assistant message, no text block, or a non-string text", () => {
    expect(childText("")).toBe("");
    expect(childText(SESSION_HEADER)).toBe("");
    expect(childText(assistantEnd({ content: [] }))).toBe("");
    expect(childText(assistantEnd({ content: "Final answer" }))).toBe("");
    expect(childText(assistantEnd({ content: [{ type: "text", text: 42 }] }))).toBe("");
  });

  it("ignores user and toolResult message_end records", () => {
    const stream = [
      assistantEnd(),
      `${JSON.stringify({
        type: "message_end",
        message: { role: "toolResult", content: [{ type: "text", text: "tool output" }] },
      })}\n`,
    ].join("");
    expect(childText(stream)).toBe("No findings.\n");
  });
});

describe("usageByModel / childUsage", () => {
  it("sums calls, input, cacheRead, output and cost.total over several messages, keyed by answering model", () => {
    const stream = [
      SESSION_HEADER,
      assistantEnd(),
      assistantEnd({
        usage: { ...USAGE, input: 50, cacheRead: 500, output: 5, cost: { total: 0.007 } },
      }),
    ].join("");
    expect([...usageByModel(stream)]).toEqual([
      [
        "zai/glm-5.4",
        { model: "zai/glm-5.4", calls: 2, input: 150, cacheRead: 1500, output: 25, cost: 0.038 },
      ],
    ]);
  });

  it("prefers responseModel over the requested model and keys each answering model separately", () => {
    const stream = [
      assistantEnd({ model: "alias", responseModel: "glm-5.4" }),
      assistantEnd({ model: "alias", responseModel: "glm-5.3-flash" }),
      assistantEnd({ model: "glm-5.4", responseModel: "" }),
    ].join("");
    // An empty responseModel falls back to model, which here is the first key again.
    expect([...usageByModel(stream).keys()]).toEqual(["zai/glm-5.4", "zai/glm-5.3-flash"]);
  });

  it("counts a record without a usable model name under `unknown`", () => {
    const stream = [
      assistantEnd({ model: undefined }),
      assistantEnd({ provider: undefined, responseModel: "glm-5.4" }),
      assistantEnd({ model: "", provider: "" }),
    ].join("");
    expect([...usageByModel(stream)]).toEqual([
      [
        "unknown",
        { model: "unknown", calls: 3, input: 300, cacheRead: 3000, output: 60, cost: 0.093 },
      ],
    ]);
  });

  it("collapses several models under the first one", () => {
    const stream = [
      assistantEnd({ responseModel: "glm-5.4" }),
      assistantEnd({ responseModel: "glm-5.3-flash" }),
    ].join("");
    expect(childUsage(stream)).toEqual({
      model: "zai/glm-5.4",
      calls: 2,
      input: 200,
      cacheRead: 2000,
      output: 40,
      cost: 0.062,
    });
  });

  it("skips malformed, blank, CRLF and truncated lines while valid records still count", () => {
    const valid = assistantEnd().trimEnd();
    const stream = [
      "not json\n",
      "\n",
      "   \n",
      "[1,2,3]\n",
      '"a string"\n',
      "null\n",
      `${valid}\r\n`,
      `${valid}\n`,
      `{"type":"message_end","message":{"role":"assistant","provider":"zai","model":"glm-5.4","content":[{"type":"text","text":"line sep"}],"usage":${JSON.stringify(USAGE)},"stopReason":"stop"}}\n`,
      // A stream cut mid-record: no LF, no closing brace.
      '{"type":"message_end","message":{"role":"assistant","provider":"zai","mod',
    ].join("");
    const usage = childUsage(stream);
    expect(usage.calls).toBe(3);
    expect(usage.model).toBe("zai/glm-5.4");
    expect(childText(stream)).toBe("line\u2028sep\n");
  });

  it("counts missing or non-numeric usage fields as 0", () => {
    const stream = [
      assistantEnd({ usage: undefined }),
      assistantEnd({ usage: { input: "7", cacheRead: null, output: Number.NaN, cost: "0.5" } }),
      assistantEnd({ usage: { input: 3, cacheRead: 4, output: 5, cost: { total: "9" } } }),
      assistantEnd({ usage: { input: 3, cacheRead: 4, output: 5, cost: {} } }),
    ].join("");
    expect(childUsage(stream)).toEqual({
      model: "zai/glm-5.4",
      calls: 4,
      input: 6,
      cacheRead: 8,
      output: 10,
      cost: 0,
    });
  });

  it("is all zeros with no model for an empty stream", () => {
    expect(childUsage("")).toEqual({ calls: 0, input: 0, cacheRead: 0, output: 0, cost: 0 });
  });
});

describe("childStatus", () => {
  it("maps a final error with an errorMessage to error with that message", () => {
    expect(
      childStatus(assistantEnd({ stopReason: "error", errorMessage: "500 upstream" })),
    ).toEqual({
      status: "error",
      errorMessage: "500 upstream",
    });
  });

  it("maps a final error without one to `Request error`", () => {
    expect(childStatus(assistantEnd({ stopReason: "error" }))).toEqual({
      status: "error",
      errorMessage: "Request error",
    });
  });

  it("maps a final aborted message without one to `Request aborted`", () => {
    expect(childStatus(assistantEnd({ stopReason: "aborted" }))).toEqual({
      status: "error",
      errorMessage: "Request aborted",
    });
  });

  it("maps a truncated final message to the truncation message text mode prints", () => {
    expect(childStatus(assistantEnd({ stopReason: "length" }))).toEqual({
      status: "error",
      errorMessage: "Response was truncated: the model reached its output token limit.",
    });
  });

  it("maps `stop` (and an empty stream) to ok", () => {
    expect(childStatus(assistantEnd())).toEqual({ status: "ok" });
    expect(childStatus("")).toEqual({ status: "ok" });
  });

  it("maps agent_settled aborted to error, keeping the last message's errorMessage", () => {
    const settled = `${JSON.stringify({ type: "agent_settled", aborted: true })}\n`;
    expect(childStatus(`${assistantEnd()}${settled}`)).toEqual({
      status: "error",
      errorMessage: "Request aborted",
    });
    expect(
      childStatus(`${assistantEnd({ errorMessage: "Request aborted by user" })}${settled}`),
    ).toEqual({ status: "error", errorMessage: "Request aborted by user" });
  });

  it("lets a final error or length win over agent_settled aborted", () => {
    const settled = `${JSON.stringify({ type: "agent_settled", aborted: true })}\n`;
    expect(
      childStatus(`${assistantEnd({ stopReason: "error", errorMessage: "boom" })}${settled}`),
    ).toEqual({
      status: "error",
      errorMessage: "boom",
    });
    expect(childStatus(`${assistantEnd({ stopReason: "length" })}${settled}`).errorMessage).toBe(
      "Response was truncated: the model reached its output token limit.",
    );
  });

  it("stays ok when agent_settled is not aborted or absent", () => {
    expect(
      childStatus(
        `${assistantEnd()}${JSON.stringify({ type: "agent_settled", aborted: false })}\n`,
      ),
    ).toEqual({
      status: "ok",
    });
  });
});

describe("formatUsageLine", () => {
  it("writes the agreed shape with the model and the cost", () => {
    expect(
      formatUsageLine(
        {
          model: "zai/glm-5.4",
          calls: 50,
          input: 217000,
          cacheRead: 1760000,
          output: 86000,
          cost: 0.1234567,
        },
        510,
      ),
    ).toBe(
      "Usage: 50 calls, 217000 in, 1760000 cache, 86000 out, 510 s, model zai/glm-5.4, cost 0.123457",
    );
  });

  it("omits the cost when it is 0", () => {
    expect(
      formatUsageLine(
        { model: "zai/glm-5.4", calls: 1, input: 10, cacheRead: 0, output: 2, cost: 0 },
        3,
      ),
    ).toBe("Usage: 1 calls, 10 in, 0 cache, 2 out, 3 s, model zai/glm-5.4");
  });

  it("omits the model when no assistant message arrived", () => {
    expect(formatUsageLine(childUsage(""), 0)).toBe("Usage: 0 calls, 0 in, 0 cache, 0 out, 0 s");
  });

  it("trims trailing zeros from the cost", () => {
    expect(formatUsageLine({ calls: 1, input: 0, cacheRead: 0, output: 0, cost: 0.5 }, 1)).toBe(
      "Usage: 1 calls, 0 in, 0 cache, 0 out, 1 s, cost 0.5",
    );
  });
});

describe("parseChildStream", () => {
  it("returns text, usage and status together", () => {
    expect(parseChildStream(assistantEnd())).toEqual({
      text: "No findings.\n",
      usage: {
        model: "zai/glm-5.4",
        calls: 1,
        input: 100,
        cacheRead: 1000,
        output: 20,
        cost: 0.031,
      },
      status: { status: "ok" },
    });
  });
});

describe("settleChild (runner rule)", () => {
  it("keeps the text of a child that exited 0 and settled ok", () => {
    expect(settleChild({ status: "ok" }, assistantEnd(), 12)).toEqual({
      status: "ok",
      errorMessage: undefined,
      text: "No findings.\n",
      usage: {
        model: "zai/glm-5.4",
        calls: 1,
        input: 100,
        cacheRead: 1000,
        output: 20,
        cost: 0.031,
      },
      seconds: 12,
    });
  });

  it("reports an exited-0 child whose final message errored as error, without its text", () => {
    const stream = assistantEnd({ stopReason: "error", errorMessage: "500 upstream" });
    const settled = settleChild({ status: "ok" }, stream, 9);
    expect(settled.status).toBe("error");
    expect(settled.errorMessage).toBe("500 upstream");
    expect(settled.text).toBe("");
    expect(settled.usage).toEqual({
      model: "zai/glm-5.4",
      calls: 1,
      input: 100,
      cacheRead: 1000,
      output: 20,
      cost: 0.031,
    });
    expect(settled.seconds).toBe(9);
  });

  it("drops the text of a child that did not exit 0 (timeout, abort, non-zero exit) but records its usage", () => {
    const stream = assistantEnd({
      content: [{ type: "text", text: "Severity: Major\nScope: 1" }],
      stopReason: "toolUse",
    });
    for (const exit of [
      { status: "timeout" as const },
      { status: "error" as const, errorMessage: "aborted by user" },
      { status: "error" as const, errorMessage: "exited with code 1" },
    ]) {
      const settled = settleChild(exit, stream, 30);
      expect(settled.status, exit.status).toBe(exit.status);
      expect(settled.errorMessage).toBe(exit.errorMessage);
      expect(settled.text).toBe("");
      expect(settled.usage.calls).toBe(1);
      expect(settled.usage.input).toBe(100);
    }
  });

  it("records zeros for a child that never produced an assistant message", () => {
    expect(settleChild({ status: "timeout" }, SESSION_HEADER, 900)).toEqual({
      status: "timeout",
      errorMessage: undefined,
      text: "",
      usage: { calls: 0, input: 0, cacheRead: 0, output: 0, cost: 0 },
      seconds: 900,
    });
  });

  it("keeps the truncated text of a `length` child while reporting it as error, as text mode did", () => {
    const settled = settleChild({ status: "ok" }, assistantEnd({ stopReason: "length" }), 5);
    expect(settled.status).toBe("error");
    expect(settled.text).toBe("No findings.\n");
  });
});
