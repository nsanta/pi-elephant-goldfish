/**
 * Unit tests for the bootstrap worker write guard: drives the default export
 * with a fake extension API (no host runtime needed, host imports are types).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import bootstrapGuard, { ROOT_FLAG, isWriteAllowed } from "../../extensions/lib/bootstrap-guard.ts";

interface Recorded {
  flags: string[];
  handler: ((event: { toolName: string; input: Record<string, unknown> }) => unknown) | null;
}

function harness(flagValue: string | undefined): Recorded {
  const rec: Recorded = { flags: [], handler: null };
  const pi = {
    registerFlag: (name: string) => {
      rec.flags.push(name);
    },
    getFlag: (name: string) => (name === ROOT_FLAG ? flagValue : undefined),
    on: (event: string, handler: Recorded["handler"]) => {
      if (event === "tool_call") rec.handler = handler;
    },
  };
  bootstrapGuard(pi as never);
  return rec;
}

describe("bootstrap-guard", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const d = mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  it("registers the root flag and a tool_call handler", () => {
    const rec = harness("/tmp/root");
    expect(rec.flags).toContain(ROOT_FLAG);
    expect(rec.handler).toBeTypeOf("function");
  });

  it("allows write/edit inside the target root and blocks writes outside it", () => {
    const outer = tempDir("egm-guard-outer-");
    const root = path.join(outer, "tree");
    mkdirSync(path.join(root, "src"), { recursive: true });
    const rec = harness(root);
    const call = (toolName: string, p: string) =>
      rec.handler?.({ toolName, input: { path: p } }) as { block?: boolean } | undefined;

    expect(call("write", path.join(root, "src", "README.md"))).toBeUndefined();
    expect(call("edit", "src/README.md")).toBeUndefined();
    expect(call("write", path.join(root, "..", "escaped.md"))).toMatchObject({ block: true });
    expect(call("edit", "../escaped.md")).toMatchObject({ block: true });
    expect(call("write", path.join(outer, "abs-escaped.md"))).toMatchObject({ block: true });
  });

  it("blocks a symlink inside the tree that points outside it", () => {
    const outer = tempDir("egm-guard-outer-");
    const root = path.join(outer, "tree");
    const outside = path.join(outer, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "target.md"), "x");
    symlinkSync(outside, path.join(root, "link"));

    expect(isWriteAllowed("link/target.md", root, root)).toBe(false);
    expect(isWriteAllowed("src/README.md", root, root)).toBe(true);
  });

  it("ignores non-mutating tools and fails closed without a root flag", () => {
    const root = tempDir("egm-guard-root-");
    const readRec = harness(root);
    expect(
      readRec.handler?.({ toolName: "read", input: { path: "/etc/passwd" } }),
    ).toBeUndefined();

    const noRoot = harness(undefined);
    expect(
      noRoot.handler?.({ toolName: "write", input: { path: path.join(root, "a.md") } }),
    ).toMatchObject({ block: true });
  });
});
