/**
 * Reader for a `pi --mode json --no-session` child's event stream.
 *
 * JSON mode writes a session header and then one `JSON.stringify`'d session
 * event per line (JSONL) to stdout, and exits 0 even when the final assistant
 * message errored. The pure functions here recover from that stream what the
 * text mode used to give the runner for free: the final text, the token usage
 * per answering model, and the status. Imports only node builtins, so the unit
 * tests run without a pi install. `buildReviewerArgv` composes the tool-call
 * guard and the validated `tools` subset from goldfish-args.ts onto the argv;
 * without them the pinned read-only default applies.
 */
import {
  DEFAULT_TOOLS,
  childToolItems,
  type NormalizedToolArgs,
} from "./goldfish-args.ts";

/** Read-only tools a Goldfish reviewer child may use (the default tool list). */
export const REVIEWER_TOOLS = DEFAULT_TOOLS;

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The seven pi thinking levels; `egm_goldfish` validates `thinking` against it before any child spawns. */
export { THINKING_LEVELS };
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Child options this repo's `egm_goldfish thinking`/`model` arguments map onto; unset keeps the calling session's settings. */
export interface ChildOptions {
  thinking?: ThinkingLevel;
  model?: string;
}

/**
 * `pi --mode json --no-session --tools <list> <prompt>`: no session file, usage
 * on stdout. With tool arguments (from `egm_goldfish`'s validated `tools` and
 * `maxToolCalls`) the validated subset replaces the default list and the tool-call
 * guard extension with its cap flag are appended, still before the prompt. The
 * optional `thinking`/`model` child options then add a `--thinking <level>` /
 * `--model <value>` segment, also before the prompt; unset keeps the calling
 * session's settings.
 */
export function buildReviewerArgv(
  prompt: string,
  toolArgs?: NormalizedToolArgs,
  childOptions: ChildOptions = {},
): string[] {
  const toolItems = toolArgs ? childToolItems(toolArgs) : ["--tools", REVIEWER_TOOLS];
  const argv = ["--mode", "json", "--no-session", ...toolItems];
  if (childOptions.thinking) {
    argv.push("--thinking", childOptions.thinking);
  }
  if (childOptions.model) {
    argv.push("--model", childOptions.model);
  }
  argv.push(prompt);
  return argv;
}

export interface ChildUsage {
  /** Answering model as `provider/model`; `unknown` when the stream names none. */
  model?: string;
  /** Assistant messages, i.e. model requests. */
  calls: number;
  input: number;
  cacheRead: number;
  output: number;
  cost: number;
}

export interface ChildStatus {
  status: "ok" | "error";
  errorMessage?: string;
}

export interface ParsedChildStream {
  text: string;
  usage: ChildUsage;
  status: ChildStatus;
}

const TRUNCATED_MESSAGE = "Response was truncated: the model reached its output token limit.";

interface AssistantRecord {
  message: Record<string, unknown>;
}

/** One JSONL record per LF-terminated line; a trailing CR is dropped, anything else is skipped. */
function records(stream: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const rawLine of stream.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record !== null && typeof record === "object" && !Array.isArray(record)) {
      out.push(record as Record<string, unknown>);
    }
  }
  return out;
}

/** The message of the last assistant `message_end` record; undefined when there is none. */
function lastAssistantMessage(stream: string): Record<string, unknown> | undefined {
  const all = assistantRecords(stream);
  return all[all.length - 1]?.message;
}

/** Every `message_end` record whose message is an assistant message, in stream order. */
function assistantRecords(stream: string): AssistantRecord[] {
  const out: AssistantRecord[] = [];
  for (const record of records(stream)) {
    if (record.type !== "message_end") continue;
    const message = record.message;
    if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
    const msg = message as Record<string, unknown>;
    if (msg.role === "assistant") out.push({ message: msg });
  }
  return out;
}

function contentBlocks(message: Record<string, unknown>): Record<string, unknown>[] {
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is Record<string, unknown> =>
      block !== null && typeof block === "object" && !Array.isArray(block),
  );
}

function numberOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function usageOf(message: Record<string, unknown>): Record<string, unknown> {
  const usage = message.usage;
  return usage !== null && typeof usage === "object" && !Array.isArray(usage)
    ? (usage as Record<string, unknown>)
    : {};
}

/** The answering model, keyed as pi's own cost accounting does; `unknown` when unusable. */
function modelKey(message: Record<string, unknown>): string {
  const provider = message.provider;
  const requested = message.model;
  const answering = message.responseModel;
  const model =
    typeof answering === "string" && answering !== ""
      ? answering
      : typeof requested === "string" && requested !== ""
        ? requested
        : "";
  return typeof provider === "string" && provider !== "" && model !== ""
    ? `${provider}/${model}`
    : "unknown";
}

/** The text blocks of the last assistant `message_end`, each followed by a newline (text mode's stdout). */
export function childText(stream: string): string {
  const last = lastAssistantMessage(stream);
  if (!last) return "";
  let text = "";
  for (const block of contentBlocks(last)) {
    if (block.type === "text" && typeof block.text === "string") text += `${block.text}\n`;
  }
  return text;
}

function emptyUsage(): ChildUsage {
  return { calls: 0, input: 0, cacheRead: 0, output: 0, cost: 0 };
}

function addUsage(total: ChildUsage, message: Record<string, unknown>): void {
  const usage = usageOf(message);
  const cost = usage.cost;
  const costTotal =
    cost !== null && typeof cost === "object" && !Array.isArray(cost)
      ? (cost as Record<string, unknown>).total
      : undefined;
  total.calls += 1;
  total.input += numberOf(usage.input);
  total.cacheRead += numberOf(usage.cacheRead);
  total.output += numberOf(usage.output);
  total.cost += numberOf(costTotal);
}

/**
 * Usage summed per answering model over every assistant `message_end`. A child
 * runs on one model, so this is one entry; a record without a usable model
 * name counts under `unknown`.
 */
export function usageByModel(stream: string): Map<string, ChildUsage> {
  const byModel = new Map<string, ChildUsage>();
  for (const { message } of assistantRecords(stream)) {
    const key = modelKey(message);
    const entry = byModel.get(key) ?? { ...emptyUsage(), model: key };
    addUsage(entry, message);
    byModel.set(key, entry);
  }
  return byModel;
}

/**
 * The child's usage: the entry of the first model, carrying the sums of every
 * model should the stream report more than one. All zeros, and no model, when
 * no assistant message arrived.
 */
export function childUsage(stream: string): ChildUsage {
  const entries = [...usageByModel(stream).values()];
  const first = entries[0];
  if (!first) return emptyUsage();
  const total = emptyUsage();
  for (const entry of entries) {
    total.calls += entry.calls;
    total.input += entry.input;
    total.cacheRead += entry.cacheRead;
    total.output += entry.output;
    total.cost += entry.cost;
  }
  return { model: first.model, ...total };
}

/**
 * Status from the stream, as text mode's exit code would have told it: `error`
 * when the last assistant message errored, was aborted or was truncated, or
 * when pi settled aborted without a final message; otherwise `ok`.
 */
export function childStatus(stream: string): ChildStatus {
  const last = lastAssistantMessage(stream);
  if (last) {
    const stopReason = last.stopReason;
    const errorMessage = typeof last.errorMessage === "string" ? last.errorMessage : undefined;
    if (stopReason === "error" || stopReason === "aborted") {
      return { status: "error", errorMessage: errorMessage || `Request ${stopReason}` };
    }
    if (stopReason === "length") {
      return { status: "error", errorMessage: TRUNCATED_MESSAGE };
    }
  }
  for (const record of records(stream)) {
    if (record.type === "agent_settled" && record.aborted === true) {
      const errorMessage =
        last && typeof last.errorMessage === "string" ? last.errorMessage : undefined;
      return { status: "error", errorMessage: errorMessage || "Request aborted" };
    }
  }
  return { status: "ok" };
}

/** Text, usage and status of one child's complete stdout. */
export function parseChildStream(stream: string): ParsedChildStream {
  return { text: childText(stream), usage: childUsage(stream), status: childStatus(stream) };
}

/**
 * `Usage: <calls> calls, <input> in, <cacheRead> cache, <output> out, <seconds> s`
 * plus `model <provider/model>` when a model answered and `, cost <total>` when
 * the summed cost is greater than 0.
 */
export function formatUsageLine(usage: ChildUsage, seconds: number): string {
  let line = `Usage: ${usage.calls} calls, ${usage.input} in, ${usage.cacheRead} cache, ${usage.output} out, ${seconds} s`;
  if (usage.model !== undefined) line += `, model ${usage.model}`;
  if (usage.cost > 0) line += `, cost ${Number(usage.cost.toFixed(6))}`;
  return line;
}

/** Wall-clock seconds the parent observed, as a whole number. */
export function elapsedSeconds(startedAtMs: number, endedAtMs: number): number {
  return Math.max(0, Math.round((endedAtMs - startedAtMs) / 1000));
}

export interface SettledChild {
  status: "ok" | "timeout" | "error";
  /** The review text; only an `ok` child's text is kept. */
  text: string;
  errorMessage?: string;
  usage: ChildUsage;
  seconds: number;
}

/**
 * Combine how the child ended (exit code, timeout or abort, with their
 * messages) with what its stream said. A child that did not exit 0 keeps the
 * runner's status and message and drops its text; one that exited 0 takes its
 * status and message from the stream, since JSON mode exits 0 on a failed final
 * message, and keeps its text only when the final message did not end in
 * `error`/`aborted` and the run was not aborted (a truncated `length` message
 * keeps its text, as text mode printed it). Usage is recorded either way.
 */
export function settleChild(
  exit: { status: "ok" | "timeout" | "error"; errorMessage?: string },
  stream: string,
  seconds: number,
): SettledChild {
  const usage = childUsage(stream);
  if (exit.status !== "ok") {
    return { status: exit.status, errorMessage: exit.errorMessage, text: "", usage, seconds };
  }
  const { status, errorMessage } = childStatus(stream);
  // Only an `ok` child's text is kept, plus a truncated `length` message (text
  // mode printed it too); an errored, aborted or interrupted child's narration
  // never reaches the report or the severity tally.
  const text =
    status === "ok" || lastAssistantMessage(stream)?.stopReason === "length"
      ? childText(stream)
      : "";
  return { status, errorMessage, text, usage, seconds };
}
