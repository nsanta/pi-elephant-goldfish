/**
 * Pure tests for the bounded child-output capture helpers used by the Goldfish
 * and bootstrap worker runners.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_CHILD_STDERR_CHARS,
  MAX_CHILD_STDOUT_CHARS,
  appendCapped,
  appendTailCapped,
} from "../../extensions/lib/child-stream.ts";

describe("child output capture", () => {
  it("appends chunks until the cap and ignores further output", () => {
    expect(appendCapped("ab", "cd", 10)).toBe("abcd");
    expect(appendCapped("abcd", "efgh", 6)).toBe("abcdef");
    expect(appendCapped("abcdef", "ghij", 6)).toBe("abcdef");
  });

  it("keeps only the tail when capped from the end", () => {
    expect(appendTailCapped("ab", "cd", 10)).toBe("abcd");
    expect(appendTailCapped("abcd", "efgh", 6)).toBe("cdefgh");
    expect(appendTailCapped("abcdef", "ghij", 6)).toBe("efghij");
  });

  it("exposes sane positive caps for stdout and stderr", () => {
    expect(MAX_CHILD_STDOUT_CHARS).toBeGreaterThan(MAX_CHILD_STDERR_CHARS);
    expect(MAX_CHILD_STDERR_CHARS).toBeGreaterThanOrEqual(10_000);
  });
});
