/**
 * Tests for the factory's shared formatting, markdown-file and report helpers
 * (factory/bin/lib/{format,files,reports}.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { firstLine, header, section } from "../../factory/bin/lib/files.ts";
import { elapsed, esc, escapeRe, money, now } from "../../factory/bin/lib/format.ts";
import {
  alink,
  fileRank,
  reportColumn,
  reportStatus,
  skeleton,
  table,
  validateReport,
} from "../../factory/bin/lib/reports.ts";

const CONTRACT = [
  "<!DOCTYPE html>",
  "<html><head><title>Artifact Template</title></head><body>",
  "<h1>Artifact Title</h1>",
  "<span>Template</span>",
  "<p>Concise subtitle, scope, or date</p>",
  "<!-- GENRE:DASHBOARD STARTER --> old starter <!-- /GENRE:DASHBOARD STARTER -->",
  '<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js"></script>',
  '<script src="https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js"></script>',
  "<!-- contract:artifact-forger v2 -->",
  "</body></html>",
].join("\n");

describe("factory format helpers", () => {
  it("escapes HTML, regex metacharacters and formats money/time", () => {
    expect(esc(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#x27;");
    expect("a.b+c".replace(new RegExp(escapeRe("a.b+c")), "X")).toBe("X");
    expect(money(3.5)).toBe("3.50");
    expect(now()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(elapsed({ started: "2026-01-01T00:00:00Z", ended: "2026-01-01T01:05:00Z" })).toBe(
      "1h05m",
    );
    expect(elapsed({ started: "2026-01-01T00:00:00Z", ended: "2026-01-01T00:07:00Z" })).toBe("7m");
  });
});

describe("factory markdown file readers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  it("reads first lines, KEY: value headers, and ## sections", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "egm-files-"));
    dirs.push(dir);
    const file = path.join(dir, "doc.md");
    writeFileSync(
      file,
      ["STATUS: READY", "GATE: PASS", "", "## Summary", "line one", "", "## Notes", "note"].join(
        "\n",
      ),
    );
    expect(firstLine(file)).toBe("STATUS: READY");
    expect(firstLine(path.join(dir, "missing.md"))).toBeNull();
    expect(header(file)).toEqual({ STATUS: "READY", GATE: "PASS" });
    expect(section(file, "Summary")).toBe("line one");
    expect(section(file, "Notes")).toBe("note");
    expect(section(file, "Missing")).toBeNull();
  });
});

describe("factory report helpers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
  });

  it("embeds a body into the design contract skeleton", () => {
    const out = skeleton(CONTRACT, "Job Title", "merged", "Subtitle", "<div>prose</div>");
    expect(out).toContain("<title>Job Title</title>");
    expect(out).toContain(">Job Title</h1>");
    expect(out).toContain(">merged<");
    expect(out).toContain("Subtitle");
    expect(out).toContain("<div>prose</div>");
    expect(out).not.toContain("old starter");
    expect(out).not.toContain("chart.js");
    expect(out).not.toContain("mermaid.min.js");
    expect(out).not.toContain("<span>Template</span>");
  });

  it("renders escaped links and tables", () => {
    expect(alink("https://example.com/a?b=1&c=2", "#1")).toBe(
      '<a href="https://example.com/a?b=1&amp;c=2">#1</a>',
    );
    expect(alink(null, "<x>")).toBe("&lt;x&gt;");
    const html = table(
      ["A", "<B>"],
      [
        ["1", esc("<x>")],
        ["2", "ok"],
      ],
    );
    expect(html).toContain("<th>A</th>");
    expect(html).toContain("<th>&lt;B&gt;</th>");
    expect(html).toContain("<td>&lt;x&gt;</td>");
    expect(html).toContain("<td>ok</td>");
  });

  it("ranks pipeline files, rounds and other files", () => {
    const dir = path.join(os.tmpdir(), "job");
    expect(fileRank(dir, path.join(dir, "spec.md"))).toEqual([0, 2, "spec.md"]);
    expect(fileRank(dir, path.join(dir, "round-2", "checks.md"))).toEqual([2, 2, "checks.md"]);
    expect(fileRank(dir, path.join(dir, "notes.md"))).toEqual([1, 0, "notes.md"]);
  });

  it("validates report structure and rejects unsafe/unfinished output", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "egm-report-"));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const write = (name: string, content: string) => {
      const p = path.join(dir, name);
      writeFileSync(p, content);
      return p;
    };
    expect(validateReport(write("a.html", "<html></html>"))).toMatch(/not a whole document/);
    expect(validateReport(write("b.html", "<!DOCTYPE html><html></html>"))).toMatch(
      /design contract marker is missing/,
    );
    expect(
      validateReport(
        write(
          "c.html",
          "<!DOCTYPE html><html><!-- contract:artifact-forger v2 --> https://x/@latest</html>",
        ),
      ),
    ).toMatch(/@latest/);
    expect(
      validateReport(
        write(
          "d.html",
          '<!DOCTYPE html><html><!-- contract:artifact-forger v2 --><script src="http://x/a.js"></script></html>',
        ),
      ),
    ).toMatch(/isn't on https/);
    expect(
      validateReport(
        write(
          "e.html",
          "<!DOCTYPE html><html><!-- contract:artifact-forger v2 --><!-- report:tldr --></html>",
        ),
      ),
    ).toMatch(/placeholder report:tldr is left/);
    expect(
      validateReport(
        write(
          "f.html",
          "<!DOCTYPE html><html><!-- contract:artifact-forger v2 --><title>Artifact Template</title></html>",
        ),
      ),
    ).toMatch(/template's title is left/);

    const invalid = write("g.html", "<html></html>");
    expect(reportStatus(null, invalid)).toEqual({
      invalid: "not a whole document: the doctype or </html> is missing",
    });
    expect(reportStatus(null, path.join(dir, "missing.html"))).toBeNull();
    expect(reportColumn(null)).toBe("-");
    expect(reportColumn({ invalid: "x" })).toBe("invalid");
    expect(reportColumn({ stale: true })).toBe("stale");
    expect(reportColumn({ stale: false })).toBe("ok");
  });
});
