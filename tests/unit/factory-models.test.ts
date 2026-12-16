/**
 * Tests for the factory's pure provider/model helpers (factory/bin/lib/models.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  LEVELS,
  SequenceMatcher,
  ValueError,
  closest,
  getCloseMatches,
  isSetting,
  parseModel,
  resolveInherit,
  unavailable,
  validModel,
} from "../../factory/bin/lib/models.ts";

describe("parseModel / validModel / isSetting", () => {
  it("parses provider/id and splits only a known thinking level suffix", () => {
    expect(parseModel("nan/glm5.3-flash")).toEqual(["nan", "glm5.3-flash", null]);
    expect(parseModel("nan/deepseek-v4-flash:high")).toEqual(["nan", "deepseek-v4-flash", "high"]);
    // A non-level colon suffix stays part of the model id (ollama-style tags).
    expect(parseModel("ollama/qwen2.5-coder:7b")).toEqual(["ollama", "qwen2.5-coder:7b", null]);
    expect(LEVELS).toContain("high");
  });

  it("rejects inherit, missing provider, bad provider chars and whitespace ids", () => {
    for (const bad of [
      "inherit/x",
      "noslash",
      "/id",
      "bad provider/id",
      "nan/",
      "nan/has space",
      42,
    ]) {
      expect(() => parseModel(bad), String(bad)).toThrow(ValueError);
    }
  });

  it("accepts inherit or a valid model as a setting", () => {
    expect(validModel("nan/glm")).toBe(true);
    expect(validModel("inherit")).toBe(false);
    expect(isSetting("inherit")).toBe(true);
    expect(isSetting("nan/glm")).toBe(true);
    expect(isSetting("nope")).toBe(false);
  });
});

describe("resolveInherit", () => {
  const savedProvider = process.env.PI_PROVIDER;
  const savedModel = process.env.PI_MODEL;
  afterEach(() => {
    if (savedProvider === undefined) delete process.env.PI_PROVIDER;
    else process.env.PI_PROVIDER = savedProvider;
    if (savedModel === undefined) delete process.env.PI_MODEL;
    else process.env.PI_MODEL = savedModel;
  });

  it("resolves inherit to the session's model only when both env vars are set", () => {
    process.env.PI_PROVIDER = "nan";
    process.env.PI_MODEL = "glm";
    expect(resolveInherit("inherit")).toBe("nan/glm");
    expect(resolveInherit("nan/other")).toBeNull();
    delete process.env.PI_MODEL;
    expect(resolveInherit("inherit")).toBeNull();
  });
});

describe("difflib helpers", () => {
  it("computes sequence ratios and close matches", () => {
    expect(new SequenceMatcher("abcd", "abcd").ratio()).toBe(1);
    expect(new SequenceMatcher("abcd", "wxyz").ratio()).toBe(0);
    expect(getCloseMatches("nan/glm", ["nan/glm", "nan/glm5.3", "zai/other"])).toEqual([
      "nan/glm",
      "nan/glm5.3",
    ]);
  });

  it("always returns at least one closest candidate when available is non-empty", () => {
    expect(closest("zzzz", ["aaaa", "bbbb"])).toHaveLength(1);
    expect(closest("zzzz", [])).toEqual([]);
  });

  it("explains an unavailable model with its provider and nearest ids", () => {
    const [why, near] = unavailable("nan/glm5.4", ["nan/glm5.3-flash", "zai/glm-5"]);
    expect(why).toBe("unknown id, or no credentials for nan");
    expect(near).toContain("nan/glm5.3-flash");
  });
});
