/**
 * Pure-function tests for the extension library modules.
 *
 * - paths.ts (resolvePersona/resolveStandard) and artifact-dir.ts
 *   (resolveArtifactDir), commands.ts (stripFrontmatter/buildCommandPayload),
 *   bootstrap-core.ts, child-process.ts, child-stream.ts, goldfish-report.ts,
 *   goldfish-review.ts, goldfish-async.ts, goldfish-args.ts and
 *   goldfish-guard.ts import only node builtins at runtime: their tests run
 *   unconditionally.
 * - state.ts value-imports `typebox`, so its tests are gated with
 *   describe.skipIf(!hostResolved): when the local pi installation cannot be
 *   resolved (see vitest.config.ts), the aliases are unset and importing the
 *   module would fail.
 *
 * Coverage note: goldfish.ts's tool registration and spawn orchestration are
 * exercised by the env-gated integration suite; its pure prompt/tally helpers
 * live in goldfish-report.ts, and the report/async shaping is unit-tested in
 * goldfish-review.test.ts and goldfish-async.test.ts. The reviewer-child argv
 * mapping (`thinking`/`model` -> `--thinking`/`--model`) and thinking-level
 * validation are covered by the host-gated block below with
 * `node:child_process` mocked, and the argv segments are pinned host-free in
 * tests/unit/child-events.test.ts.
 */
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { buildReviewerArgv } from "../../extensions/lib/child-events.ts";
import { resolveToolArgs } from "../../extensions/lib/goldfish-args.ts";
import { hostResolved } from "../helpers/host.ts";

import * as bootstrap from "../../extensions/lib/bootstrap-core.ts";

// Every goldfish.ts child goes through this mock: it records the argv and
// closes with code 0 right away, so no real `pi` runs in the unit suite.
const spawnedArgv: string[][] = [];
vi.mock("node:child_process", () => ({
  spawn: vi.fn((_cmd: string, argv: string[]) => {
    spawnedArgv.push(argv);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exitCode: 0,
      kill: vi.fn(),
    });
    setImmediate(() => child.emit("close", 0, null));
    return child;
  }),
}));

import {
  askOptionsProblem,
  formatAskOption,
  normalizeAskOptions,
  stripRecommendedMarker,
} from "../../extensions/lib/ask-options.ts";
import { PACKAGE_ROOT, resolvePersona, resolveStandard } from "../../extensions/lib/paths.ts";
import {
  nextAvailableReportPath,
  normalizeFeatureSlug,
  resolveArtifactDir,
  resolveArtifactLayout,
  resolveArtifactPath,
} from "../../extensions/lib/artifact-dir.ts";
import {
  EGM_SKILL_COMMANDS,
  buildCommandPayload,
  stripFrontmatter,
} from "../../extensions/lib/commands.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURES = path.join(REPO_ROOT, "scripts", "fixtures");

// ---------------------------------------------------------------------------
// ask-options.ts — egm_ask option normalization
// ---------------------------------------------------------------------------

describe("normalizeAskOptions", () => {
  it("passes plain strings through as titles", () => {
    expect(normalizeAskOptions(["Option A", "Option B"])).toEqual([
      { title: "Option A" },
      { title: "Option B" },
    ]);
  });

  it("normalizes {title, description} objects (the shape models reach for)", () => {
    expect(
      normalizeAskOptions([
        {
          title: "Remove the router",
          description: "Tier = floor tier, computed from hard rules.\nRemoves one model call.",
        },
        { title: "Keep router + stability gates" },
      ]),
    ).toEqual([
      {
        title: "Remove the router",
        description: "Tier = floor tier, computed from hard rules. Removes one model call.",
      },
      { title: "Keep router + stability gates" },
    ]);
  });

  it("accepts mixed arrays of both shapes", () => {
    expect(normalizeAskOptions(["Plain", { title: "Structured", description: "why" }])).toEqual([
      { title: "Plain" },
      { title: "Structured", description: "why" },
    ]);
  });

  it("drops null/undefined entries defensively", () => {
    const raw: Array<string | { title: string } | null | undefined> = [
      null,
      "Real option",
      undefined,
    ];
    expect(normalizeAskOptions(raw)).toEqual([{ title: "Real option" }]);
  });

  it("drops options left empty after normalization", () => {
    expect(normalizeAskOptions(["(Recommended)", { title: "" }, "Real option"])).toEqual([
      { title: "Real option" },
    ]);
  });

  it("produces at least the two options the dialog needs from the smallest legal call", () => {
    const options = normalizeAskOptions([{ title: "A", description: "first" }, "B"]);
    expect(options.length).toBe(2);
  });
});

describe("stripRecommendedMarker", () => {
  it("strips trailing bracketed markers (the observed failure shape)", () => {
    expect(stripRecommendedMarker("Remove the router (Recommended)")).toBe("Remove the router");
    expect(stripRecommendedMarker("Keep as-is (recommended)")).toBe("Keep as-is");
    expect(stripRecommendedMarker("Keep as-is：（Recommended）")).toBe("Keep as-is");
  });

  it("strips leading markers", () => {
    expect(stripRecommendedMarker("(Recommended) Keep as-is")).toBe("Keep as-is");
    expect(stripRecommendedMarker("Recommended: remove the router")).toBe("remove the router");
  });

  it("leaves ordinary prose containing the word untouched", () => {
    expect(stripRecommendedMarker("Use the recommended settings")).toBe(
      "Use the recommended settings",
    );
    expect(stripRecommendedMarker("Recommended for delayed approval")).toBe(
      "Recommended for delayed approval",
    );
  });
});

describe("formatAskOption", () => {
  it("renders titles alone when there is no description", () => {
    expect(formatAskOption({ title: "Option A" })).toBe("Option A");
  });

  it("joins title and description with an em dash", () => {
    expect(formatAskOption({ title: "Option A", description: "why" })).toBe("Option A — why");
  });
});

describe("askOptionsProblem", () => {
  it("returns null when two or more usable options remain", () => {
    expect(askOptionsProblem([{ title: "A" }, { title: "B" }])).toBeNull();
  });

  it("flags an empty or single-option gate after normalization", () => {
    expect(askOptionsProblem([])).toMatch(/at least 2 non-empty options/);
    expect(askOptionsProblem([{ title: "A" }])).toMatch(/at least 2 non-empty options/);
    expect(askOptionsProblem(normalizeAskOptions(["(Recommended)", { title: "Only" }]))).toMatch(
      /at least 2 non-empty options/,
    );
  });
});

// ---------------------------------------------------------------------------
// paths.ts — persona / standard resolution
// ---------------------------------------------------------------------------

describe("resolvePersona", () => {
  const rows: Array<[canonical: string, ...aliases: string[]]> = [
    ["zoom_out", "zoom_out", "egm-zoom-out"],
    ["comprehension", "comprehension", "egm-comprehension"],
    ["design_critic", "design_critic", "egm-design"],
    ["implementation_readiness", "implementation_readiness", "egm-implementation-readiness"],
    ["structural", "structural", "egm-structural"],
    ["style", "style", "egm-style"],
    ["codebase_details", "codebase_details", "egm-codebase-details"],
  ];

  it("resolves all 7 alias-table rows (canonical name + every alias)", () => {
    for (const [canonical, ...aliases] of rows) {
      for (const alias of aliases) {
        const resolved = resolvePersona(alias);
        expect(resolved.canonicalName, `alias ${alias}`).toBe(canonical);
        expect(resolved.absolutePath).toBe(path.join(PACKAGE_ROOT, `agents/${canonical}.md`));
        expect(existsSync(resolved.absolutePath), resolved.absolutePath).toBe(true);
      }
    }
  });

  it("resolves '/'-paths against the workspace root and returns the basename as canonical name", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-persona-"));
    try {
      mkdirSync(path.join(ws, "people"), { recursive: true });
      const rel = path.join("people", "my-persona.md");
      writeFileSync(path.join(ws, rel), "# Custom persona\n");
      const byRelative = resolvePersona(rel, ws);
      expect(byRelative.absolutePath).toBe(path.resolve(ws, rel));
      expect(byRelative.canonicalName).toBe("my-persona");

      const abs = path.resolve(ws, rel);
      const byAbsolute = resolvePersona(abs, ws);
      expect(byAbsolute.absolutePath).toBe(abs);
      expect(byAbsolute.canonicalName).toBe("my-persona");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rejects the synthesizer role instructively (both spellings)", () => {
    for (const name of ["synthesizer", "egm-synthesizer"]) {
      expect(() => resolvePersona(name)).toThrow(/do not pass it as a reviewer/);
    }
  });

  it("rejects bootstrap_orchestrator instructively (both spellings)", () => {
    for (const name of ["bootstrap_orchestrator", "egm-bootstrap-orchestrator"]) {
      expect(() => resolvePersona(name)).toThrow(/use the egm-bootstrap skill/);
    }
  });

  it("rejects unknown shortnames with the valid shortname list", () => {
    expect(() => resolvePersona("not_a_persona")).toThrow(/Unknown persona/);
    expect(() => resolvePersona("not_a_persona")).toThrow(/zoom_out/);
  });

  it("rejects relative traversal and absolute paths outside workspace/package roots", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-persona-ws-"));
    try {
      expect(() => resolvePersona("../../etc/passwd", ws)).toThrow(/escapes the workspace/);
      expect(() => resolvePersona("/etc/passwd", ws)).toThrow(/escapes the workspace/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rejects a directory or a symlink escaping the workspace", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-persona-ws-"));
    const outside = mkdtempSync(path.join(os.tmpdir(), "egm-persona-out-"));
    try {
      mkdirSync(path.join(ws, "dir"));
      expect(() => resolvePersona("dir/", ws)).toThrow(/not a regular file/);
      writeFileSync(path.join(outside, "steal.md"), "# x\n");
      symlinkSync(path.join(outside, "steal.md"), path.join(ws, "link.md"));
      expect(() => resolvePersona("./link.md", ws)).toThrow(/escapes the workspace/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("allows a '..'-prefixed filename that is still inside the workspace", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-persona-ws-"));
    try {
      writeFileSync(path.join(ws, "..notes.md"), "# notes\n");
      expect(resolvePersona("./..notes.md", ws).absolutePath).toBe(path.join(ws, "..notes.md"));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("resolveStandard", () => {
  const standards = [
    "feature-spec-standard",
    "heilmeier-standard",
    "implementation-readiness-standard",
    "re-implementation-standard",
    "zoom-out-standard",
  ];

  it("resolves all 5 canonical names and their .md filename aliases", () => {
    for (const name of standards) {
      const byName = resolveStandard(name);
      expect(byName.canonicalName).toBe(name);
      expect(byName.absolutePath).toBe(
        path.join(PACKAGE_ROOT, `resources/document_standards/${name}.md`),
      );
      expect(existsSync(byName.absolutePath)).toBe(true);

      const byFile = resolveStandard(`${name}.md`);
      expect(byFile.canonicalName).toBe(name);
      expect(byFile.absolutePath).toBe(byName.absolutePath);
    }
  });

  it("resolves '/'-paths against the workspace root", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-standard-"));
    try {
      const rel = path.join("docs", "my-standard.md");
      mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
      writeFileSync(path.join(ws, rel), "# Standard\n");
      const resolved = resolveStandard(rel, ws);
      expect(resolved.absolutePath).toBe(path.resolve(ws, rel));
      expect(resolved.canonicalName).toBe("my-standard");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rejects unknown shortnames instructively", () => {
    expect(() => resolveStandard("no-such-standard")).toThrow(/Unknown standard/);
    expect(() => resolveStandard("no-such-standard")).toThrow(/heilmeier-standard/);
  });

  it("rejects a path escaping the workspace", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-standard-ws-"));
    try {
      expect(() => resolveStandard("../../etc/passwd", ws)).toThrow(/escapes the workspace/);
      expect(() => resolveStandard("/etc/passwd", ws)).toThrow(/escapes the workspace/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// artifact-dir.ts — resolveArtifactDir
// ---------------------------------------------------------------------------

describe("resolveArtifactDir", () => {
  const savedEnv = process.env.EGM_ARTIFACT_DIR;

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.EGM_ARTIFACT_DIR;
    else process.env.EGM_ARTIFACT_DIR = savedEnv;
  });

  it("EGM_ARTIFACT_DIR env override wins and the directory is created", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-art-ws-"));
    const override = path.join(mkdtempSync(path.join(os.tmpdir(), "egm-art-env-")), "reports");
    process.env.EGM_ARTIFACT_DIR = override;
    try {
      const resolved = resolveArtifactDir(ws);
      expect(resolved).toBe(override);
      expect(existsSync(override)).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(override, { recursive: true, force: true });
    }
  });

  it("an AGENTS.md marker line wins over the default (relative value resolved against the workspace root)", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-art-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "# Guide\nEGM artifact directory: artifacts\n");
      const resolved = resolveArtifactDir(ws);
      expect(resolved).toBe(path.resolve(ws, "artifacts"));
      expect(existsSync(path.join(ws, "artifacts"))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("the env override wins over an AGENTS.md marker", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-art-ws-"));
    const override = path.join(mkdtempSync(path.join(os.tmpdir(), "egm-art-env-")), "reports");
    process.env.EGM_ARTIFACT_DIR = override;
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact directory: ignored\n");
      expect(resolveArtifactDir(ws)).toBe(override);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(override, { recursive: true, force: true });
    }
  });

  it("a CLAUDE.md marker is honored when no AGENTS.md exists", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-art-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    try {
      writeFileSync(path.join(ws, "CLAUDE.md"), "EGM artifact directory: claude-artifacts\n");
      expect(resolveArtifactDir(ws)).toBe(path.resolve(ws, "claude-artifacts"));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("defaults to '.' (the workspace root itself) with no env and no marker", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-art-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    try {
      expect(resolveArtifactDir(ws)).toBe(ws);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rejects a marker value that escapes the workspace", () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), "egm-art-outer-"));
    const ws = path.join(outer, "ws");
    mkdirSync(ws);
    delete process.env.EGM_ARTIFACT_DIR;
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact directory: ../escaped\n");
      expect(() => resolveArtifactDir(ws)).toThrow(/must stay inside the workspace/);
      expect(existsSync(path.join(outer, "escaped"))).toBe(false);
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact directory: /etc\n");
      expect(() => resolveArtifactDir(ws)).toThrow(/must stay inside the workspace/);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("rejects a workspace symlink that points outside the workspace", () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), "egm-art-outer-"));
    const ws = path.join(outer, "ws");
    const outside = path.join(outer, "outside");
    mkdirSync(ws);
    mkdirSync(outside);
    delete process.env.EGM_ARTIFACT_DIR;
    try {
      symlinkSync(outside, path.join(ws, "reports"));
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact directory: reports\n");
      expect(() => resolveArtifactDir(ws)).toThrow(/must stay inside the workspace/);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// artifact-dir.ts — structured artifact layout (resolveArtifactLayout,
// normalizeFeatureSlug, resolveArtifactPath)
// ---------------------------------------------------------------------------

describe("resolveArtifactPath (structured layout)", () => {
  const savedDir = process.env.EGM_ARTIFACT_DIR;
  const savedLayout = process.env.EGM_ARTIFACT_LAYOUT;

  afterEach(() => {
    if (savedDir === undefined) delete process.env.EGM_ARTIFACT_DIR;
    else process.env.EGM_ARTIFACT_DIR = savedDir;
    if (savedLayout === undefined) delete process.env.EGM_ARTIFACT_LAYOUT;
    else process.env.EGM_ARTIFACT_LAYOUT = savedLayout;
  });

  function makeWorkspace(): string {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-layout-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    delete process.env.EGM_ARTIFACT_LAYOUT;
    return ws;
  }

  it("defaults to structured: feature artifacts land under <artifact-dir>/egm/<slug>/ and the directory is created", () => {
    const ws = makeWorkspace();
    try {
      const p = resolveArtifactPath(ws, { name: "design_draft.md", slug: "Webhook Delivery!" });
      expect(p).toBe(path.resolve(ws, "egm", "webhook-delivery", "design_draft.md"));
      expect(existsSync(path.resolve(ws, "egm", "webhook-delivery"))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("EGM_ARTIFACT_LAYOUT=flat reproduces the legacy flat path (no egm/, no slug)", () => {
    const ws = makeWorkspace();
    process.env.EGM_ARTIFACT_LAYOUT = "flat";
    try {
      expect(resolveArtifactPath(ws, { name: "design_draft.md", slug: "whatever" })).toBe(
        path.resolve(ws, "design_draft.md"),
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("an `EGM artifact layout: flat` AGENTS.md marker is honored when env is unset", () => {
    const ws = makeWorkspace();
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact layout: flat\n");
      expect(resolveArtifactLayout(ws)).toBe("flat");
      expect(resolveArtifactPath(ws, { name: "r.md", slug: "s" })).toBe(path.resolve(ws, "r.md"));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("the env layout wins over the AGENTS.md marker", () => {
    const ws = makeWorkspace();
    process.env.EGM_ARTIFACT_LAYOUT = "structured";
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact layout: flat\n");
      expect(resolveArtifactLayout(ws)).toBe("structured");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("an unrecognized layout value is skipped, letting a recognized marker decide", () => {
    const ws = makeWorkspace();
    process.env.EGM_ARTIFACT_LAYOUT = "fancy";
    try {
      writeFileSync(path.join(ws, "AGENTS.md"), "EGM artifact layout: flat\n");
      expect(resolveArtifactLayout(ws)).toBe("flat");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("with no recognized config anywhere, the layout resolves to structured", () => {
    const ws = makeWorkspace();
    try {
      expect(resolveArtifactLayout(ws)).toBe("structured");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("bootstrap kind lands under egm/bootstrap regardless of slug", () => {
    const ws = makeWorkspace();
    try {
      const p = resolveArtifactPath(ws, {
        name: "bootstrap_report.md",
        kind: "bootstrap",
        slug: "ignored",
      });
      expect(p).toBe(path.resolve(ws, "egm", "bootstrap", "bootstrap_report.md"));
      expect(existsSync(path.resolve(ws, "egm", "bootstrap"))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("bootstrap kind in flat mode stays flat", () => {
    const ws = makeWorkspace();
    process.env.EGM_ARTIFACT_LAYOUT = "flat";
    try {
      expect(resolveArtifactPath(ws, { name: "bootstrap_report.md", kind: "bootstrap" })).toBe(
        path.resolve(ws, "bootstrap_report.md"),
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("a missing slug falls back to 'design' in structured mode", () => {
    const ws = makeWorkspace();
    try {
      expect(resolveArtifactPath(ws, { name: "concepts_brief.md" })).toBe(
        path.resolve(ws, "egm", "design", "concepts_brief.md"),
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rejects '.' and '..' artifact names instead of escaping the artifact directory", () => {
    const ws = makeWorkspace();
    try {
      expect(() => resolveArtifactPath(ws, { name: "..", slug: "s" })).toThrow(
        /Invalid artifact file name/,
      );
      expect(() => resolveArtifactPath(ws, { name: ".", slug: "s" })).toThrow(
        /Invalid artifact file name/,
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("normalizeFeatureSlug", () => {
  it("kebab-cases mixed case, punctuation, and repeated separators", () => {
    expect(normalizeFeatureSlug("Webhook Delivery!")).toBe("webhook-delivery");
    expect(normalizeFeatureSlug("  Foo__Bar  ")).toBe("foo-bar");
    expect(normalizeFeatureSlug("a---b")).toBe("a-b");
  });

  it("caps length at 64 characters and never ends with a dash", () => {
    expect(normalizeFeatureSlug("x".repeat(80))).toHaveLength(64);
    expect(normalizeFeatureSlug(`edge-${"y".repeat(80)}`)).not.toMatch(/-$/);
  });

  it("falls back to 'design' for empty or non-alphanumeric input", () => {
    expect(normalizeFeatureSlug("")).toBe("design");
    expect(normalizeFeatureSlug("!!!")).toBe("design");
  });
});

describe("nextAvailableReportPath", () => {
  function makeReportDir(): string {
    return mkdtempSync(path.join(os.tmpdir(), "egm-reports-"));
  }

  it("returns <base>.md unchanged when nothing exists", () => {
    const dir = makeReportDir();
    try {
      expect(nextAvailableReportPath(dir, "goldfish_review_report.md")).toBe(
        path.join(dir, "goldfish_review_report.md"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("appends -2 and -3 around existing reports", () => {
    const dir = makeReportDir();
    try {
      writeFileSync(path.join(dir, "r.md"), "x");
      expect(nextAvailableReportPath(dir, "r.md")).toBe(path.join(dir, "r-2.md"));
      writeFileSync(path.join(dir, "r-2.md"), "x");
      expect(nextAvailableReportPath(dir, "r.md")).toBe(path.join(dir, "r-3.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes the extension to lowercase .md and adds it when missing", () => {
    const dir = makeReportDir();
    try {
      expect(nextAvailableReportPath(dir, "r.MD")).toBe(path.join(dir, "r.md"));
      writeFileSync(path.join(dir, "r.md"), "x");
      expect(nextAvailableReportPath(dir, "r.MD")).toBe(path.join(dir, "r-2.md"));
      expect(nextAvailableReportPath(dir, "notes")).toBe(path.join(dir, "notes.md"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("composes with the structured layout: collisions stay inside the slug directory", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-layout-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    delete process.env.EGM_ARTIFACT_LAYOUT;
    try {
      const first = resolveArtifactPath(ws, { name: "r.md", slug: "s" });
      writeFileSync(first, "x");
      const second = nextAvailableReportPath(path.dirname(first), path.basename(first));
      expect(second).toBe(path.resolve(ws, "egm", "s", "r-2.md"));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("composes with flat mode: collisions stay in the flat artifact directory", () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "egm-layout-ws-"));
    delete process.env.EGM_ARTIFACT_DIR;
    process.env.EGM_ARTIFACT_LAYOUT = "flat";
    try {
      const first = resolveArtifactPath(ws, { name: "r.md", slug: "s" });
      expect(first).toBe(path.resolve(ws, "r.md"));
      writeFileSync(first, "x");
      expect(nextAvailableReportPath(path.dirname(first), path.basename(first))).toBe(
        path.resolve(ws, "r-2.md"),
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
      delete process.env.EGM_ARTIFACT_LAYOUT;
    }
  });
});

// ---------------------------------------------------------------------------
// commands.ts — stripFrontmatter / buildCommandPayload
// ---------------------------------------------------------------------------

describe("stripFrontmatter", () => {
  it("strips a leading frontmatter block at byte 0", () => {
    const md = "---\nname: egm-review\ndescription: x\n---\nBody instructions here.";
    expect(stripFrontmatter(md)).toBe("Body instructions here.");
  });

  it("leaves later '---' separators in the body untouched", () => {
    const md = "---\nname: x\n---\nBody\n\n---\nUser arguments: keep me";
    expect(stripFrontmatter(md)).toBe("Body\n\n---\nUser arguments: keep me");
  });

  it("leaves content without a byte-0 frontmatter fence unchanged", () => {
    const md = "intro text\n---\nnot frontmatter\n---\nbody";
    expect(stripFrontmatter(md)).toBe(md);
  });
});

describe("buildCommandPayload", () => {
  it("returns the trimmed body when args are empty or whitespace", () => {
    expect(buildCommandPayload("  body  ", "")).toBe("body");
    expect(buildCommandPayload("body", "   ")).toBe("body");
  });

  it("appends the user arguments after a byte-0-free separator line", () => {
    expect(buildCommandPayload("body", "docs/design.md uninterrupted")).toBe(
      "body\n\n---\nUser arguments: docs/design.md uninterrupted",
    );
  });

  it("the 7 command aliases each map to their own skill directory", () => {
    expect(EGM_SKILL_COMMANDS).toHaveLength(7);
    const commands = new Set<string>();
    for (const spec of EGM_SKILL_COMMANDS) {
      expect(commands.has(spec.command), `duplicate command /${spec.command}`).toBe(false);
      commands.add(spec.command);
      expect(spec.command).toBe(spec.skill);
      expect(spec.description.trim()).toBeTruthy();
      expect(existsSync(path.join(REPO_ROOT, "skills", spec.skill, "SKILL.md"))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// bootstrap-core.ts — pure functions (host-free)
// ---------------------------------------------------------------------------

describe("bootstrap-core pure functions", () => {
  describe("extractJson", () => {
    it("parses a plain JSON object", () => {
      expect(bootstrap.extractJson('{"a": 1}')).toEqual({ a: 1 });
    });

    it("parses a fenced ```json block", () => {
      expect(bootstrap.extractJson('```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    });

    it("parses a plain fenced block without a language tag", () => {
      expect(bootstrap.extractJson('```\n{"a": 1}\n```')).toEqual({ a: 1 });
    });

    it("extracts JSON wrapped in prose", () => {
      expect(bootstrap.extractJson('Here is the result: {"a": 1} — hope it helps')).toEqual({
        a: 1,
      });
    });

    it("prefers the fenced block over an earlier brace span", () => {
      const text = 'noise {not json} then:\n```json\n{"ok": true}\n```';
      expect(bootstrap.extractJson(text)).toEqual({ ok: true });
    });

    it("returns undefined on garbage", () => {
      expect(bootstrap.extractJson("no json here at all")).toBeUndefined();
      expect(bootstrap.extractJson("")).toBeUndefined();
      expect(bootstrap.extractJson("{broken")).toBeUndefined();
    });
  });

  describe("validateSubtreeIndex", () => {
    const valid = {
      subtree_index: [
        {
          path: "src/core",
          summary: "Core engine.",
          interface: ["Engine"],
          invariants: ["Deterministic"],
          side_effects: [],
        },
      ],
    };

    it("accepts a valid worker return", () => {
      const result = bootstrap.validateSubtreeIndex(valid);
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("accepts a minimal worker return (optional fields omitted)", () => {
      const result = bootstrap.validateSubtreeIndex({
        subtree_index: [{ path: "a", summary: "b" }],
      });
      expect(result.ok).toBe(true);
    });

    it("rejects a non-object worker return", () => {
      for (const bad of ["string", null, 42, []]) {
        const result = bootstrap.validateSubtreeIndex(bad);
        expect(result.ok).toBe(false);
        expect(result.errors[0]).toMatch(/must be a JSON object/);
      }
    });

    it("rejects a missing or non-array subtree_index", () => {
      for (const bad of [{}, { subtree_index: "nope" }]) {
        const result = bootstrap.validateSubtreeIndex(bad);
        expect(result.ok).toBe(false);
        expect(result.errors[0]).toMatch(/subtree_index must be an array/);
      }
    });

    it("rejects absolute paths and '..' segments in subtree_index.path", () => {
      for (const badPath of ["/etc/passwd", "../escape", "a/../../b", "C:\\Windows"]) {
        const result = bootstrap.validateSubtreeIndex({
          subtree_index: [{ path: badPath, summary: "x" }],
        });
        expect(result.ok, badPath).toBe(false);
        expect(result.errors[0], badPath).toMatch(/must be relative to the target root/);
      }
      expect(bootstrap.isSafeRelativePath("src/core")).toBe(true);
      expect(bootstrap.isSafeRelativePath("./src")).toBe(true);
      expect(bootstrap.isSafeRelativePath("..")).toBe(false);
      expect(bootstrap.isSafeRelativePath("/abs")).toBe(false);
    });

    it("rejects entries with wrong field types (nothing coerced)", () => {
      const result = bootstrap.validateSubtreeIndex({
        subtree_index: [
          { path: 1, summary: null },
          { path: "ok", summary: "ok", interface: "not-an-array" },
          { path: "ok", summary: "ok", invariants: [7] },
        ],
      });
      expect(result.ok).toBe(false);
      expect(result.errors.join("\n")).toMatch(/subtree_index\[0\]\.path must be a string/);
      expect(result.errors.join("\n")).toMatch(/subtree_index\[0\]\.summary must be a string/);
      expect(result.errors.join("\n")).toMatch(
        /subtree_index\[1\]\.interface must be an array of strings/,
      );
      expect(result.errors.join("\n")).toMatch(
        /subtree_index\[2\]\.invariants must contain only strings/,
      );
    });
  });

  describe("discoverTree on scripts/fixtures/bootstrap-tree-6", () => {
    it("lists every directory, its files, and root manifests", () => {
      const tree = bootstrap.discoverTree(path.join(FIXTURES, "bootstrap-tree-6"));
      expect([...tree.dirs.keys()].sort()).toEqual(
        [
          "",
          "lib",
          "lib/math",
          "src",
          "src/api",
          "src/core",
          "src/util",
          "tests",
          "tools",
          "tools/gen",
          "web",
          "web/client",
        ].sort(),
      );
      expect(tree.dirs.get("")).toEqual(["package.json"]);
      expect(tree.dirs.get("lib/math")).toEqual(["ops.py"]);
      expect(tree.dirs.get("src/api")).toEqual(["routes.ts"]);
      // readdir order is filesystem-dependent: compare as sorted sets.
      expect(tree.dirs.get("src/core")?.sort()).toEqual(["README.md", "engine.ts"]);
      expect(tree.dirs.get("src/util")).toEqual(["format.ts"]);
      expect(tree.dirs.get("tests")).toEqual(["engine_test.ts"]);
      expect(tree.dirs.get("tools/gen")).toEqual(["render.sh"]);
      expect(tree.dirs.get("web/client")).toEqual(["app.js"]);
      expect(tree.manifests).toEqual(["package.json"]);
    });
  });

  describe("pruneTree", () => {
    it("keeps production-source dirs (and ancestors of survivors) and drops the test-only tests/ dir", () => {
      const tree = bootstrap.discoverTree(path.join(FIXTURES, "bootstrap-tree-6"));
      expect(bootstrap.pruneTree(tree)).toEqual([
        "lib",
        "lib/math",
        "src",
        "src/api",
        "src/core",
        "src/util",
        "tools",
        "tools/gen",
        "web",
        "web/client",
      ]);
    });
  });

  describe("partitionTree", () => {
    it("returns the depth-1 branches when 3-5 of them exist (bootstrap-tree-6)", () => {
      const tree = bootstrap.discoverTree(path.join(FIXTURES, "bootstrap-tree-6"));
      const partitions = bootstrap.partitionTree(bootstrap.pruneTree(tree));
      expect(partitions).toEqual(["lib", "src", "tools", "web"]);
    });

    it("walks deeper when fewer than 3 nodes exist at a shallower depth", () => {
      const dirs = ["a/x", "a/y", "a/z", "b/p", "b/q"];
      expect(bootstrap.partitionTree(dirs)).toEqual(["a/x", "a/y", "a/z", "b/p", "b/q"]);
    });

    it("groups the synthetic 16-flat fixture into the 4 largest branches plus one fallback partition", () => {
      const dirs = Array.from({ length: 16 }, (_, i) => `dir-${String(i + 1).padStart(2, "0")}`);
      const partitions = bootstrap.partitionTree(dirs);
      expect(partitions.length).toBeLessThanOrEqual(5);
      expect(partitions).toContain(""); // fallback partition at the root
      expect(partitions).toEqual(["dir-01", "dir-02", "dir-03", "dir-04", ""]);
      // Every directory is owned by exactly one partition.
      const assigned = bootstrap.assignPartitionDirs(partitions, dirs);
      expect([...assigned.values()].flat().sort()).toEqual(dirs.sort());
      expect(assigned.get("")).toHaveLength(12);
    });
  });

  describe("verifyContractFiles on a temp-scaffolded tree", () => {
    let root = "";
    let discovered: import("../../extensions/lib/bootstrap-core.ts").DiscoveredTree;

    const peanutReadme = (linkTarget: string, verification = "Run `npm test`.") =>
      [
        "# core",
        "",
        "## Interface",
        "Exposes the Engine API.",
        "",
        "## Invariants",
        "- Deterministic ordering.",
        "",
        "## Side Effects",
        "- None.",
        "",
        "## Verification",
        verification,
        "",
        `See [engine](${linkTarget}).`,
        "",
      ].join("\n");

    beforeAll(() => {
      root = mkdtempSync(path.join(os.tmpdir(), "egm-contract-"));
      mkdirSync(path.join(root, "src", "core"), { recursive: true });
      mkdirSync(path.join(root, "src", "api"), { recursive: true });
      mkdirSync(path.join(root, "docs"), { recursive: true });
      writeFileSync(path.join(root, "src", "core", "engine.ts"), "export const e = 1;\n");
      writeFileSync(path.join(root, "src", "api", "routes.ts"), "export const r = 1;\n");
      writeFileSync(path.join(root, "src", "core", "README.md"), peanutReadme("./engine.ts"));
      writeFileSync(
        path.join(root, "src", "api", "README.md"),
        peanutReadme("./does-not-exist.md"),
      );
      writeFileSync(
        path.join(root, "docs", "README.md"),
        [
          "# docs",
          "",
          "## Overview",
          "Repository documentation.",
          "",
          "## Subdirectories & Boundaries",
          "- none",
          "",
        ].join("\n"),
      );
      mkdirSync(path.join(root, "empty"), { recursive: true });
      writeFileSync(path.join(root, "empty", "README.md"), "");
      discovered = {
        dirs: new Map([
          ["", []],
          ["src", []],
          ["src/core", ["engine.ts", "README.md"]],
          ["src/api", ["routes.ts", "README.md"]],
          ["docs", ["README.md"]],
          ["empty", ["README.md"]],
        ]),
        manifests: [],
      };
    });

    afterAll(() => {
      if (root) rmSync(root, { recursive: true, force: true });
    });

    it("reports a missing contract file", () => {
      const violations = bootstrap.verifyContractFiles(
        [path.join(root, "ghost", "README.md")],
        root,
        discovered,
        "npm test",
      );
      expect(violations.join("\n")).toMatch(/contract file is missing/);
    });

    it("reports an empty contract file", () => {
      const violations = bootstrap.verifyContractFiles(
        [path.join(root, "empty", "README.md")],
        root,
        discovered,
        "npm test",
      );
      expect(violations.join("\n")).toMatch(/contract file is empty/);
    });

    it("reports a broken relative link", () => {
      const violations = bootstrap.verifyContractFiles(
        [path.join(root, "src", "api", "README.md")],
        root,
        discovered,
        "npm test",
      );
      expect(violations.join("\n")).toMatch(/broken relative link "\.\/does-not-exist\.md"/);
    });

    it("reports a relative link that escapes the target tree", () => {
      const file = path.join(root, "src", "core", "README.md");
      const original = readFileSync(file, "utf8");
      try {
        writeFileSync(file, peanutReadme("../../../outside.md"));
        const violations = bootstrap.verifyContractFiles([file], root, discovered, "npm test");
        expect(violations.join("\n")).toMatch(/escapes the target tree/);
      } finally {
        writeFileSync(file, original);
      }
    });

    it("reports a peanut contract with a missing required section", () => {
      const file = path.join(root, "src", "core", "README.md");
      const original = readFileSync(file, "utf8");
      try {
        const withoutInvariants = original.replace(/## Invariants[\s\S]*?(?=## Side Effects)/, "");
        writeFileSync(file, withoutInvariants);
        const violations = bootstrap.verifyContractFiles([file], root, discovered, "npm test");
        expect(violations.join("\n")).toMatch(/missing Invariants section/);
      } finally {
        writeFileSync(file, original);
      }
    });

    it("reports a peanut contract with an empty required section", () => {
      const file = path.join(root, "src", "core", "README.md");
      const original = readFileSync(file, "utf8");
      try {
        const emptied = original.replace(
          /## Invariants\n[\s\S]*?(?=## Side Effects)/,
          "## Invariants\n\n",
        );
        writeFileSync(file, emptied);
        const violations = bootstrap.verifyContractFiles([file], root, discovered, "npm test");
        expect(violations.join("\n")).toMatch(/Invariants section is empty/);
      } finally {
        writeFileSync(file, original);
      }
    });

    it("reports a Verification section that omits the discovered command", () => {
      const file = path.join(root, "src", "core", "README.md");
      const original = readFileSync(file, "utf8");
      try {
        writeFileSync(file, peanutReadme("./engine.ts", "Run the tests somehow."));
        const violations = bootstrap.verifyContractFiles([file], root, discovered, "npm test");
        expect(violations.join("\n")).toMatch(/Verification section does not mention "npm test"/);
      } finally {
        writeFileSync(file, original);
      }
    });

    it("reports a valid peanut contract and a valid blueprint with no violations", () => {
      const violations = bootstrap.verifyContractFiles(
        [path.join(root, "src", "core", "README.md"), path.join(root, "docs", "README.md")],
        root,
        discovered,
        "npm test",
      );
      expect(violations).toEqual([]);
    });
  });
});

describe.skipIf(!hostResolved)("state.ts payload validation (host-gated)", () => {
  it("accepts a compact plain object and rejects non-objects and oversized values", async () => {
    const state = await import("../../extensions/lib/state.ts");
    expect(state.validateStateValue({ stage: "review", round: 2 }).ok).toBe(true);
    expect(state.validateStateValue([]).ok).toBe(false);
    expect(state.validateStateValue("scalar").ok).toBe(false);
    expect(state.validateStateValue(null).ok).toBe(false);
    const huge = { body: "x".repeat(state.MAX_STATE_BYTES + 1) };
    const result = state.validateStateValue(huge);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/bytes; the limit is/);
  });
});

// ---------------------------------------------------------------------------
// goldfish.ts — reviewer child argv (host-gated, spawn mocked)
// ---------------------------------------------------------------------------

describe.skipIf(!hostResolved)("goldfish.ts reviewer child argv (host-gated)", () => {
  const savedPath = process.env.PATH;
  const savedArtifactEnv = {
    EGM_ARTIFACT_DIR: process.env.EGM_ARTIFACT_DIR,
    EGM_ARTIFACT_LAYOUT: process.env.EGM_ARTIFACT_LAYOUT,
  };
  let execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: { cwd: string },
  ) => Promise<{ details: { reportPath: string } }>;
  let workspace: string;

  beforeAll(async () => {
    const goldfish = await import("../../extensions/lib/goldfish.ts");
    goldfish.registerGoldfishTool({
      registerTool: (tool: { execute: typeof execute }) => {
        execute = tool.execute;
      },
      on: () => () => {},
    } as never);
  });

  beforeEach(() => {
    spawnedArgv.length = 0;
    // Keep the report inside the temp workspace whatever the shell has set.
    delete process.env.EGM_ARTIFACT_DIR;
    delete process.env.EGM_ARTIFACT_LAYOUT;
    workspace = mkdtempSync(path.join(os.tmpdir(), "egm-goldfish-"));
    writeFileSync(path.join(workspace, "design.md"), "# Design\n");
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    process.env.PATH = savedPath;
    for (const [name, value] of Object.entries(savedArtifactEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function run(params: Record<string, unknown>) {
    return execute(
      "call",
      {
        reviewers: ["zoom_out", "codebase_details"],
        targetFile: "design.md",
        ...params,
      },
      undefined,
      undefined,
      { cwd: workspace },
    );
  }

  function expectPrompt(argv: string[]): string {
    // The prompt is one argument: everything after the flags is a single string
    // naming the persona file and the target document.
    const prompt = argv.at(-1);
    expect(argv.indexOf(prompt!)).toBe(argv.length - 1);
    expect(prompt).toMatch(/^You are a Goldfish reviewer subagent/);
    return prompt!;
  }

  it("with neither argument the argv is main's JSON-mode child plus the guard's tool items, then the prompt", async () => {
    await run({});
    expect(spawnedArgv).toHaveLength(2);
    for (const argv of spawnedArgv) {
      expect(argv).toEqual(buildReviewerArgv(expectPrompt(argv), resolveToolArgs({})));
      expect(argv).not.toContain("--thinking");
      expect(argv).not.toContain("--model");
    }
  });

  it("with thinking only every child gets `--thinking <level>` before the prompt", async () => {
    await run({ thinking: "low" });
    expect(spawnedArgv).toHaveLength(2);
    for (const argv of spawnedArgv) {
      expect(argv).toEqual(
        buildReviewerArgv(expectPrompt(argv), resolveToolArgs({}), { thinking: "low" }),
      );
      expect(argv).not.toContain("--model");
    }
  });

  it("with model only every child gets `--model <value>` before the prompt", async () => {
    await run({ model: "provider/id" });
    expect(spawnedArgv).toHaveLength(2);
    for (const argv of spawnedArgv) {
      expect(argv).toEqual(
        buildReviewerArgv(expectPrompt(argv), resolveToolArgs({}), { model: "provider/id" }),
      );
      expect(argv).not.toContain("--thinking");
    }
  });

  it("with both, `--thinking` comes before `--model`, the prompt is last", async () => {
    await run({ thinking: "high", model: "provider/id" });
    expect(spawnedArgv).toHaveLength(2);
    for (const argv of spawnedArgv) {
      expect(argv).toEqual(
        buildReviewerArgv(expectPrompt(argv), resolveToolArgs({}), {
          thinking: "high",
          model: "provider/id",
        }),
      );
    }
  });

  it("a blank model (empty or whitespace) counts as absent; a padded one is trimmed", async () => {
    await run({ model: "" });
    await run({ model: "  " });
    await run({ model: "  provider/id  " });
    expect(spawnedArgv).toHaveLength(6);
    for (const argv of spawnedArgv.slice(0, 4)) {
      expect(argv).toEqual(buildReviewerArgv(expectPrompt(argv), resolveToolArgs({})));
    }
    for (const argv of spawnedArgv.slice(4)) {
      expect(argv).toEqual(
        buildReviewerArgv(expectPrompt(argv), resolveToolArgs({}), { model: "provider/id" }),
      );
    }
  });

  it("an invalid thinking level throws naming the value and all seven levels, spawning nothing", async () => {
    for (const bad of ["ultra", "Low"]) {
      spawnedArgv.length = 0;
      await expect(run({ thinking: bad })).rejects.toThrow(/thinking level/);
      await expect(run({ thinking: bad })).rejects.toThrow(new RegExp(`"${bad}"`));
      for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
        await expect(run({ thinking: bad })).rejects.toThrow(new RegExp(`\\b${level}\\b`));
      }
      expect(spawnedArgv).toHaveLength(0);
    }
  });

  it("the level check runs before the pi lookup: with PATH empty the level error wins", async () => {
    process.env.PATH = "";
    const error = await run({ thinking: "ultra" }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/thinking level "ultra"/);
    expect((error as Error).message).not.toMatch(/pi binary is unavailable/);
    expect(spawnedArgv).toHaveLength(0);
  });

  it("writes no report when the level is rejected (a thrown call has no artifact)", async () => {
    await expect(run({ thinking: "ultra" })).rejects.toThrow();
    expect(existsSync(path.join(workspace, "egm"))).toBe(false);
  });
});
