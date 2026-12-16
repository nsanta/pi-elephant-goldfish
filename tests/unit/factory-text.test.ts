/**
 * Tests for the factory scripts' shared text helpers (factory/bin/lib/text.ts):
 * the Python `splitlines` and `fnmatch` semantics used by `job` and `gate` for
 * protected paths, lens excludes, and output parsing.
 */
import { describe, expect, it } from "vitest";
import { fnmatch, repr, splitlines } from "../../factory/bin/lib/text.ts";

describe("splitlines (Python semantics)", () => {
  it("splits on LF, CRLF, CR and the other Unicode/ASCII line boundaries", () => {
    expect(splitlines("a\nb\r\nc\rd")).toEqual(["a", "b", "c", "d"]);
    expect(splitlines("a\u2028b\u2029c")).toEqual(["a", "b", "c"]);
    expect(splitlines("single")).toEqual(["single"]);
    expect(splitlines("")).toEqual([""]);
  });
});

describe("repr (Python-ish)", () => {
  it("quotes strings and escapes control characters", () => {
    expect(repr("plain")).toBe("'plain'");
    expect(repr("it's")).toBe('"it\'s"');
    expect(repr("a\nb\tc\\d")).toBe("'a\\nb\\tc\\\\d'");
    expect(repr(42)).toBe("42");
  });
});

describe("fnmatch (Python semantics)", () => {
  it("matches `*` across path separators and `?` for exactly one character", () => {
    expect(fnmatch("factory/checks.sh", "factory/*")).toBe(true);
    expect(fnmatch("factory/bin/job.ts", "factory/*")).toBe(true);
    expect(fnmatch("a/b", "a?b")).toBe(true);
    expect(fnmatch("a/b", "a?b?")).toBe(false);
  });

  it("supports character classes and negated classes", () => {
    expect(fnmatch("file1.txt", "file[0-9].txt")).toBe(true);
    expect(fnmatch("filea.txt", "file[0-9].txt")).toBe(false);
    expect(fnmatch("filea.txt", "file[!0-9].txt")).toBe(true);
    expect(fnmatch("a]b", "a[]]b")).toBe(true);
  });

  it("escapes regex metacharacters in literal patterns", () => {
    expect(fnmatch("a+b(c).txt", "a+b(c).txt")).toBe(true);
    expect(fnmatch("a+b(c)Xtxt", "a+b(c).txt")).toBe(false);
  });

  it("never throws on malformed classes or ranges (matches nothing)", () => {
    expect(fnmatch("x", "x[")).toBe(false); // unclosed `[` is a literal
    expect(fnmatch("x[", "x[")).toBe(true);
    expect(fnmatch("m", "[z-a]")).toBe(false);
    expect(fnmatch("anything", "[z-a]")).toBe(false);
  });
});
