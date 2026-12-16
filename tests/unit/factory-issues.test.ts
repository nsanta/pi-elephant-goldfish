/**
 * Tests for the factory's issue snapshot/contract helpers (factory/bin/lib/issues.ts):
 * heading/task parsing, the issue contract checks, quoting and slug generation.
 */
import { describe, expect, it } from "vitest";
import { issueProblems, issueSection, quote, slugify, task } from "../../factory/bin/lib/issues.ts";

const opts = { labels: { queue: "factory" }, base: "main", designExists: () => false };

describe("issueSection / task", () => {
  it("extracts GitHub-flavoured level-2 sections case-insensitively", () => {
    const body = ["Intro", "## Done when", "- [ ] one", "## Phases ##", "- [ ] Phase 0 — x"].join(
      "\n",
    );
    expect(issueSection(body, "Done when")).toBe("- [ ] one\n");
    expect(issueSection(body, "phases")).toBe("- [ ] Phase 0 — x");
    expect(issueSection(body, "Missing")).toBeNull();
    expect(issueSection("## Last", "last")).toBe("");
  });

  it("parses task-list item text for -/*/+ and checked boxes", () => {
    expect(task("- [ ] thing")).toBe("thing");
    expect(task("  * [x] done")).toBe("done");
    expect(task("+ [X]")).toBe("");
    expect(task("not a task")).toBeNull();
  });
});

describe("issueProblems", () => {
  const valid = {
    number: 7,
    title: "Add a thing",
    labels: [{ name: "factory" }],
    body: [
      "## Why",
      "because",
      "## Done when",
      "- [ ] it works",
      "## Phases",
      "- [ ] Phase 0 — first",
      "- [ ] Phase 1 — second",
    ].join("\n"),
  };

  it("accepts a valid issue contract", () => {
    expect(issueProblems(valid, opts)).toEqual([]);
  });

  it("reports missing queue label, trailing punctuation and missing Done when checklist", () => {
    const problems = issueProblems(
      { ...valid, number: 9, title: "Fix it?", labels: [], body: "## Why\nx" },
      opts,
    );
    expect(problems).toContain("#9 isn't labeled factory");
    expect(problems).toContain("the title ends with '?'; drop the trailing punctuation");
    expect(problems).toContain("no ## Done when checklist");
  });

  it("rejects malformed or non-consecutive phases", () => {
    expect(
      issueProblems({ ...valid, body: "## Done when\n- [ ] x\n## Phases\n- nope" }, opts),
    ).toContain("## Phases isn't a list of `- [ ] Phase N — title` lines");
    expect(
      issueProblems(
        {
          ...valid,
          body: "## Done when\n- [ ] x\n## Phases\n- [ ] Phase 0 — a\n- [ ] Phase 2 — b",
        },
        opts,
      ),
    ).toContain("## Phases isn't numbered consecutively from 0 or 1: found 0, 2");
  });

  it("validates Design-level records and whether they exist on the base", () => {
    const base = {
      ...valid,
      body: `${valid.body}\nDesign-level: yes\nSee docs/designs/demo.md`,
    };
    expect(issueProblems(base, opts)).toContain("docs/designs/demo.md isn't on origin/main");
    expect(issueProblems(base, { ...opts, designExists: () => true })).toEqual([]);
    expect(issueProblems({ ...valid, body: `${valid.body}\nDesign-level: yes` }, opts)).toContain(
      "Design-level: yes names no docs/designs/<name>.md record",
    );
    expect(
      issueProblems(
        { ...valid, body: `${valid.body}\nDesign-level: yes\nSee docs/designs/../x.md` },
        opts,
      ),
    ).toContain("Design-level: yes names no docs/designs/<name>.md record");
  });
});

describe("quote / slugify", () => {
  it("quotes every line and handles an empty body", () => {
    expect(quote("a\nb")).toBe("> a\n> b");
    expect(quote("   ")).toBe("> (empty)");
  });

  it("builds a slug from the first four lowercase alphanumeric words", () => {
    expect(slugify("Add a Nice Feature (v2) with extras")).toBe("add-a-nice-feature");
    expect(slugify("!!!")).toBe("issue");
  });
});
