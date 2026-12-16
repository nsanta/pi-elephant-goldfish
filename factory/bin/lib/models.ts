/**
 * Pure provider/model parsing helpers for the factory scripts: `provider/id`
 * parsing and validation, `inherit` resolution, and the ported difflib
 * helpers used for "closest model" hints. Node builtins only.
 */

/** Thinking levels accepted as a `provider/id:level` suffix and by `egm.thinking`. */
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export class ValueError extends Error {}

/** `provider/id` or `provider/id:level` → (provider, id, level or null); ValueError otherwise.
 *
 * Only a known level is split off: any other `:suffix` stays part of the id, as
 * pi-subagents treats it (`ollama/qwen2.5-coder:7b` is one id). `inherit` is not a
 * model, so `inherit/x` is refused too. */
export function parseModel(value: unknown): [string, string, string | null] {
  const text = typeof value === "string" ? value : "";
  const slash = text.indexOf("/");
  const provider = slash === -1 ? "" : text.slice(0, slash);
  const rest = slash === -1 ? "" : text.slice(slash + 1);
  if (slash === -1 || provider === "inherit" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider))
    throw new ValueError(String(value));
  const colon = rest.lastIndexOf(":");
  let modelId = rest;
  let level: string | null = null;
  if (colon !== -1 && LEVELS.includes(rest.slice(colon + 1))) {
    modelId = rest.slice(0, colon);
    level = rest.slice(colon + 1);
  }
  if (!modelId || /\s/.test(modelId)) throw new ValueError(String(value));
  return [provider, modelId, level];
}

export function validModel(value: unknown): boolean {
  try {
    parseModel(value);
    return true;
  } catch (e) {
    if (e instanceof ValueError) return false;
    throw e;
  }
}

export function isSetting(value: unknown): boolean {
  return value === "inherit" || validModel(value);
}

/** `inherit` → the session's model (PI_PROVIDER/PI_MODEL, set for every command pi runs), else null. */
export function resolveInherit(value: string): string | null {
  const provider = process.env.PI_PROVIDER,
    model = process.env.PI_MODEL;
  if (value === "inherit" && provider && model) return `${provider}/${model}`;
  return null;
}

// ---- difflib, ported: SequenceMatcher and get_close_matches ----------------

/** Python's difflib.SequenceMatcher without autojunk (the inputs are short ids), enough for ratio(). */
export class SequenceMatcher {
  private a: string;
  private b: string;
  private b2j: Map<string, number[]>;

  constructor(a: string, b: string) {
    this.a = a;
    this.b = b;
    this.b2j = new Map();
    for (const [j, ch] of [...b].entries()) {
      const list = this.b2j.get(ch);
      if (list) list.push(j);
      else this.b2j.set(ch, [j]);
    }
  }

  findLongestMatch(alo: number, ahi: number, blo: number, bhi: number): [number, number, number] {
    let bestI = alo,
      bestJ = blo,
      bestSize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map<number, number>();
      for (const j of this.b2j.get([...this.a][i] ?? "") ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestSize) {
          bestI = i - k + 1;
          bestJ = j - k + 1;
          bestSize = k;
        }
      }
      j2len = newj2len;
    }
    return [bestI, bestJ, bestSize];
  }

  matchingBlocks(): Array<[number, number, number]> {
    const queue: Array<[number, number, number, number]> = [[0, this.a.length, 0, this.b.length]];
    const blocks: Array<[number, number, number]> = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop()!;
      const [i, j, k] = this.findLongestMatch(alo, ahi, blo, bhi);
      if (k) {
        blocks.push([i, j, k]);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    blocks.push([this.a.length, this.b.length, 0]);
    return blocks;
  }

  ratio(): number {
    const [la, lb] = [[...this.a].length, [...this.b].length];
    const matches = this.matchingBlocks().reduce((sum, [, , k]) => sum + k, 0);
    return (2 * matches) / (la + lb);
  }
}

/** difflib.get_close_matches: through the three ratios with cutoff, best `n` first; ties keep the larger id first (heapq.nlargest). */
export function getCloseMatches(
  word: string,
  possibilities: string[],
  n = 3,
  cutoff = 0.5,
): string[] {
  const scored: Array<[number, string]> = [];
  for (const s of possibilities) {
    const sm = new SequenceMatcher(word, s);
    if (sm.ratio() >= cutoff) scored.push([sm.ratio(), s]);
  }
  return scored
    .sort((x, y) => y[0] - x[0] || (x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0))
    .slice(0, n)
    .map(([, s]) => s);
}

/** Up to n ids from `available` that look most like `value`, best first (always one when available isn't empty). */
export function closest(value: string, available: string[], n = 3): string[] {
  let matches = getCloseMatches(value, available, n, 0.5);
  if (!matches.length && available.length) {
    matches = [
      available.reduce((best, a) =>
        new SequenceMatcher(value, a).ratio() > new SequenceMatcher(value, best).ratio() ? a : best,
      ),
    ];
  }
  return matches;
}

/** Why an explicit setting isn't in what pi lists (its provider is listed, so the id is wrong,
 * or it isn't) and the closest ids to copy, as (why, nearest). */
export function unavailable(value: string, available: string[]): [string, string] {
  const [provider, modelId] = parseModel(value);
  const near = closest(`${provider}/${modelId}`, available).join(", ") || "none";
  return [`unknown id, or no credentials for ${provider}`, near];
}
