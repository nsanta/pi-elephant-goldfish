# AGENTS.md

## Artifact generation (artifact-forger)

- Source of truth: the sibling package `../pi-artifact-forger` (design contract + agent + skill). After editing the package, run `npm run install:agent` there — never edit installed copies (`~/.pi/agent/agents/artifact-forger.md`, `~/.pi/agent/artifact-forger/_template.html`) in place.
- When asked for a dashboard, report, diagram, visual explainer, or interactive tool, **delegate generation to the `artifact-forger` subagent** (pass the task and this directory as cwd). Do not build artifacts inline — the design system is bulky and stays out of the main session's context.
- Small tweaks to an existing artifact (add a chart, switch a value, change wording): edit the HTML in place; no subagent needed.
- `artifacts/_template.html` is the versioned design contract — **never overwrite it**. Generated artifacts under `artifacts/*.html` are versioned review records (deliberately not gitignored).
- Cataloged docs (`docs/`) are Markdown by default, per the OKF v0.3 spec. The existing OKF-HTML documents (`okf:` meta headers; contract: `okf_god/docs/okf-html.html`) stay as per-document exceptions, and OKF-HTML is an export target, not the default for new docs. Every concept records honest provenance (`generated.by` and `generated.at`), and no `stale_after` without a known review cycle. For artifacts: markdown is the source of truth; HTML artifacts are human-facing projections. Plan changes go into the markdown first, then the artifact is regenerated — never the reverse.
- Defaults: `dusk` palette, light mode. Override per artifact via prompt (e.g. "use the nordic palette").

## Setup and validation

- Fresh checkout: `npm ci` (installs `vitest`, `typescript`, `oxlint` and `oxfmt`). Pi loads the TypeScript sources directly, so there is no build step, and there is no env file to copy.
- Manual runs: `pi -e .` loads the package from the repo root. The `pi` binary on `PATH` (or `PI_PKG_DIR`) is also how the test suite finds the host packages it aliases; without one, those suites skip.
- Validation, the same commands as `factory/checks.sh`: `npm run typecheck` (`tsc --noEmit` over `extensions/`, `factory/bin/` and `tests/`), `npm run lint` (`oxlint --deny-warnings`), `npm run format:check` (`oxfmt --check`; `npm run format` rewrites), `npm test` (unit tests; `tests/integration` is skipped unless `EGM_E2E` is set because it spawns the real pi CLI and spends model quota) and `npm run check:content` (frontmatter and relative-link integrity). There is no build step.
- No dev server: a library/agent tool has no port.

## Software factory

`/factory run` builds every open GitHub issue labeled `factory` through
intake → spec → build → gate → review → approve, one PR per issue. State is in
`factory/jobs/` (gitignored); `factory/bin/job` is its only writer. Checks:
`factory/checks.sh`. Project notes for the agents: `factory/project.md`.
Dashboard: `factory/bin/dashboard`, then open
http://127.0.0.1:8000/dashboard.html.

Each job works in its own git worktree, a full checkout of the repo at
`.worktrees/<job-id>` (gitignored). A tool run from the repo root that doesn't
read `.gitignore` sees those copies too; exclude `.worktrees/` in its config.

EGM artifact directory: factory/egm
