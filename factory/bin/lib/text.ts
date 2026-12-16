// Shared pure text helpers for the factory scripts (`job`, `gate`).
//
// Run by Node directly (type stripping); `tests/unit/factory-text.test.ts` pins
// the semantics these helpers port from Python.

/** Python's str.splitlines(): \n, \r, \r\n, \v, \f, \x1c-\x1e, \x85, \u2028, \u2029. */
export function splitlines(text: string): string[] {
  // eslint-disable-next-line no-control-regex
  return text.split(/\r\n|\n|\r|\v|\f|\x1c|\x1d|\x1e|\x85|\u2028|\u2029/);
}

/** repr() of a string as Python prints it in a message: single quotes, double quotes when it holds `'` and no `"`. */
export function repr(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value);
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const body = value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(new RegExp(quote, "g"), `\\${quote}`);
  return quote + body + quote;
}

/**
 * Python's fnmatch.fnmatch: `*` matches anything including `/`, `?` one
 * character, `[seq]`/`[!seq]` character classes (`]` is a member right after
 * `[` or `[!`; an unclosed `[` is a literal). No pattern can throw: a class the
 * regex engine rejects, or an out-of-order range such as `[z-a]`, matches
 * nothing.
 */
export function fnmatch(path: string, pattern: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c !== "[") re += c.replace(/([.+^${}()|[\]\\])/g, "\\$1");
    else {
      // The class ends at the next `]`, past a leading `!` and a `]` in first place; unclosed, `[` is a literal.
      let j = i + 1;
      if (pattern[j] === "!") j++;
      if (pattern[j] === "]") j++;
      j = pattern.indexOf("]", j);
      if (j < 0) {
        re += "\\[";
        continue;
      }
      // Inside a class only the `-` between two members, neither a `-`, is more than a member: a range.
      const body = pattern.slice(i + 1, j);
      const first = body.startsWith("!") ? 1 : 0;
      let set = first ? "^" : "";
      for (let k = first; k < body.length; k++) {
        const m = body[k];
        set +=
          m === "-" &&
          k > first &&
          k < body.length - 1 &&
          body[k - 1] !== "-" &&
          body[k + 1] !== "-"
            ? "-"
            : m.replace(/[\\^[\]-]/g, "\\$&");
      }
      re += `[${set}]`;
      i = j;
    }
  }
  try {
    return new RegExp(`^${re}$`).test(path);
  } catch {
    return false;
  }
}
