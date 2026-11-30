# AGENTS.md

## Artifact generation (artifact-forger)

- Source of truth: the sibling package `../pi-artifact-forger` (design contract + agent + skill). After editing the package, run `npm run install:agent` there — never edit installed copies (`~/.pi/agent/agents/artifact-forger.md`, `~/.pi/agent/artifact-forger/_template.html`) in place.
- When asked for a dashboard, report, diagram, visual explainer, or interactive tool, **delegate generation to the `artifact-forger` subagent** (pass the task and this directory as cwd). Do not build artifacts inline — the design system is bulky and stays out of the main session's context.
- Small tweaks to an existing artifact (add a chart, switch a value, change wording): edit the HTML in place; no subagent needed.
- `artifacts/_template.html` is the versioned design contract — **never overwrite it**. Generated artifacts under `artifacts/*.html` are versioned review records (deliberately not gitignored).
- Cataloged docs (`docs/`) are Markdown by default, per the OKF v0.3 spec. The existing OKF-HTML documents (`okf:` meta headers; contract: `okf_god/docs/okf-html.html`) stay as per-document exceptions, and OKF-HTML is an export target, not the default for new docs. Every concept records honest provenance (`generated.by` and `generated.at`), and no `stale_after` without a known review cycle. For artifacts: markdown is the source of truth; HTML artifacts are human-facing projections. Plan changes go into the markdown first, then the artifact is regenerated — never the reverse.
- Defaults: `dusk` palette, light mode. Override per artifact via prompt (e.g. "use the nordic palette").
