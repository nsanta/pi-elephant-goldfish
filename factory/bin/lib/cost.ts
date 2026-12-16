/**
 * Cost and token accounting for factory runs: pi session JSONL scanning
 * (child + orchestrator sessions), token buckets, and the session folder
 * encoding. Node builtins only.
 */
import { existsSync, globSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const REPORT_NEEDLE = "Forge the HTML report"; // the forger's prompt, right after the job's header

/** Python's round(x, 2) for sums (half-even on exact ties is not reachable with these floats). */
export const round2 = (x: number) => Math.round(x * 100) / 100;

// The orchestrator's own session opens with the first sentence of prompts/factory.md (a test pins
// the two together, since an installed project has no prompts/): the rule that tells it from a
// developer's own top-level session.
export const ORCHESTRATOR_NEEDLE = "Load the `factory` skill";

/** Tokens of one bucket: uncached input, cache reads, output (`reasoning` is inside it) and the calls they came from. */
export interface Tokens {
  in: number;
  cache: number;
  out: number;
  calls: number;
}

/** The token half of the cost scan, handed back by `sync` and never a property of the job, so `save` can't write it. */
export interface TokenCount {
  /** Per `provider/model` over the job's child sessions, sorted by model like `model_spend`. */
  models: Record<string, Tokens>;
  /** The orchestrator's own session inside the job's window: one total, not per model. */
  orchestrator: Tokens;
  /** Every orchestrator entry in the window by its `(id, timestamp)` key, so a total over jobs counts a shared entry once. */
  entries: Map<string, Tokens>;
}

export const zeroTokens = (): Tokens => ({ in: 0, cache: 0, out: 0, calls: 0 });

/** What the `tokens` column shows: input, cache reads and output together. */
export const tokenTotal = (t: Tokens): number => t.in + t.cache + t.out;

/** Count an assistant message in a bucket: one call, and 0 for every field its `usage` lacks (or all of them without one). */
export function addTokens(t: Tokens, usage: any): void {
  t.in += (usage ?? {}).input ?? 0;
  t.cache += (usage ?? {}).cacheRead ?? 0;
  t.out += (usage ?? {}).output ?? 0;
  t.calls += 1;
}

/** Add bucket `b` into `a`. */
export function plusTokens(a: Tokens, b: Tokens): void {
  a.in += b.in;
  a.cache += b.cache;
  a.out += b.out;
  a.calls += b.calls;
}

/** pi's session folder for this repo: <session dir>/--<cwd>--.
 *
 * pi encodes the cwd the same way (`--` + the path without its leading
 * separator, every `/`, `\` and `:` as `-` + `--`). The running orchestrator
 * names its own session file in PI_SESSION_FILE; when that file sits in this
 * repo's folder, the folder is the one to read, wherever the session dir is. */
export function sessionsDir(repo: string): string {
  const cwd = repo
    .replace(/^[/\\]/, "")
    .replace(/\\/g, "-")
    .replace(/\//g, "-")
    .replace(/:/g, "-");
  const name = `--${cwd}--`;
  const live = process.env.PI_SESSION_FILE;
  if (live && basename(dirname(live)) === name) return dirname(live);
  const root =
    process.env.PI_CODING_AGENT_SESSION_DIR ?? join(homedir(), ".pi", "agent", "sessions");
  return join(root, name);
}

export function promptText(entry: any): string {
  const content = entry.message.content;
  if (typeof content === "string") return content;
  return (content as any[])
    .filter((b) => b !== null && typeof b === "object")
    .map((b) => b.text ?? "")
    .join(" ");
}

export interface CostOptions {
  repo: string;
  jobsDir: string;
  /** Override the session folder (tests); defaults to sessionsDir(repo). */
  sessionsRoot?: string;
  reportNeedle?: string;
  orchestratorNeedle?: string;
}

/** Parse a JSONL session file line by line, skipping malformed lines. */
export function readJsonLines(path: string): any[] {
  const out: any[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A truncated or malformed session line must not crash cost accounting.
    }
  }
  return out;
}

/** Dollars and tokens of every pi child session whose first message names this job's folder.
 *
 * pi-subagents stores each child under its launching session's folder as
 * `<run id>/run-<n>/session.jsonl`, and pi prices every assistant message
 * itself (`message.usage.cost.total`). Every factory prompt starts with
 * `Job folder: <path>/`, which ties a session to its job across orchestrator
 * sessions. A resumed child starts from a copy of the stored session, so an
 * entry can appear in two files with the same id and timestamp; count each
 * such entry once. The same pass sums, per `provider/model`, the tokens pi
 * records on every counted message (`input`, `cacheRead`, `output`; a missing
 * field is 0, as `cost.total` is), and reads the orchestrator's own session
 * (`orchestratorTokens`), whose cost never reaches the dollars. Returns the
 * total, the spend per `provider/model` (as each message records it), so the
 * cost can be seen per model, the forger's share: the sessions whose prompt
 * also says `Forge the HTML report`, summed again into `report_cost_usd`, and
 * the tokens. */
export function scanCost(
  job: Record<string, any>,
  options: CostOptions,
): [number, Record<string, number>, number, TokenCount] {
  const needle = `Job folder: ${join(options.jobsDir, job.id)}/`;
  const root = options.sessionsRoot ?? sessionsDir(options.repo);
  const tokens: TokenCount = { models: {}, orchestrator: zeroTokens(), entries: new Map() };
  if (!existsSync(root)) return [0, {}, 0, tokens];
  const seen = new Set<string>();
  let total = 0,
    reportTotal = 0;
  const spend: Record<string, number> = {};
  const perModel: Record<string, Tokens> = {};
  // Sorted by path, so the earliest run is read first when a resumed child's copied
  // history shares entry ids with the original (Python walked the directory in its own order).
  for (const rel of globSync("*/**/run-*/session.jsonl", { cwd: root }).sort()) {
    const entries = readJsonLines(join(root, rel));
    const firstUser = entries.find(
      (e) => e.type === "message" && (e.message ?? {}).role === "user",
    );
    const first = firstUser ? promptText(firstUser) : "";
    if (!firstUser || !first.includes(needle)) continue;
    for (const e of entries) {
      const msg = e.message;
      const key = `${e.id}\u0000${e.timestamp}`;
      if (
        e.type === "message" &&
        msg !== null &&
        typeof msg === "object" &&
        msg.role === "assistant" &&
        !seen.has(key)
      ) {
        seen.add(key);
        const cost = ((msg.usage ?? {}).cost ?? {}).total ?? 0;
        total += cost;
        const model = msg.provider && msg.model ? `${msg.provider}/${msg.model}` : "unknown";
        spend[model] = (spend[model] ?? 0) + cost;
        if (first.includes(options.reportNeedle ?? REPORT_NEEDLE)) reportTotal += cost;
        addTokens((perModel[model] ??= zeroTokens()), msg.usage);
      }
    }
  }
  const sorted: Record<string, number> = {};
  for (const k of Object.keys(spend).sort()) sorted[k] = round2(spend[k]);
  for (const k of Object.keys(perModel).sort()) tokens.models[k] = perModel[k];
  tokens.orchestrator = orchestratorTokens(
    job,
    root,
    tokens.entries,
    options.orchestratorNeedle ?? ORCHESTRATOR_NEEDLE,
  );
  return [round2(total), sorted, round2(reportTotal), tokens];
}

/** The orchestrator's own session inside the job's window: one total, and each entry by its `(id, timestamp)` key.
 *
 * The orchestrator's session is a `.jsonl` file directly in the session folder
 * (a child's is under a `run-*` folder) whose first user message loads the
 * `factory` skill. Its assistant entries fall to the job from `started` to
 * `ended`, to now while `ended` is null, compared as dates: pi writes
 * milliseconds and `now()` doesn't, and a string compare would order `.500Z`
 * before `Z`. A job without a parsable `started` gets none. The same entry can
 * be in two files (a session resumed from a copy), so each key counts once, here
 * and in `job summary`'s total over jobs. `cost.total` is never read. */
export function orchestratorTokens(
  job: Record<string, any>,
  root: string,
  entries: Map<string, Tokens>,
  orchestratorNeedle: string = ORCHESTRATOR_NEEDLE,
): Tokens {
  const total = zeroTokens();
  const start = Date.parse(job.started);
  if (Number.isNaN(start)) return total;
  const end = job.ended ? Date.parse(job.ended) : Date.now();
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (!name.endsWith(".jsonl") || !statSync(path).isFile()) continue;
    const parsed = readJsonLines(path);
    const firstUser = parsed.find((e) => e.type === "message" && (e.message ?? {}).role === "user");
    if (!firstUser || !promptText(firstUser).includes(orchestratorNeedle)) continue;
    for (const e of parsed) {
      const msg = e.message;
      if (
        e.type !== "message" ||
        msg === null ||
        typeof msg !== "object" ||
        msg.role !== "assistant"
      )
        continue;
      const key = `${e.id}\u0000${e.timestamp}`;
      if (entries.has(key)) continue;
      const at = Date.parse(e.timestamp);
      if (!(at >= start && at <= end)) continue;
      const t = zeroTokens();
      addTokens(t, msg.usage);
      entries.set(key, t);
      plusTokens(total, t);
    }
  }
  return total;
}
