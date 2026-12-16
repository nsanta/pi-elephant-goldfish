# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Strict TypeScript check (`npm run typecheck` / `tsconfig.json`), lint (`npm run lint` / `oxlint --deny-warnings` / `.oxlintrc.json`), formatting (`npm run format` / `npm run format:check` / `oxfmt` / `.oxfmtrc.json`), a GitHub Actions `check` workflow, and `engines.node >=22.18.0`.
- Bootstrap worker write guard (`extensions/lib/bootstrap-guard.ts`): `write`/`edit` calls are confined to the target tree (symlink-aware, fails closed without a root flag).
- Shared child-process runner (`extensions/lib/child-process.ts`) with bounded output capture (`child-stream.ts`), plus shared factory helpers (`factory/bin/lib/text.ts`, `models.ts`, `cost.ts`, `egm.ts`, `config.ts`, `format.ts`, `files.ts`, `reports.ts`, `issues.ts`, `process.ts`) used by `job` and `gate`.

### Changed

- Artifact directory markers in `AGENTS.md`/`CLAUDE.md` must resolve inside the workspace; persona/standard paths are confined to the workspace or package root and must be regular files.
- `egm_state` requires a plain JSON object within 16 KiB; `egm_ask` rejects fewer than two usable options after normalization.
- `egm_bootstrap` validates worker-returned paths, rejects contract files/links escaping the target tree, and writes reports atomically with unique names; pure discovery/pruning/verification logic moved to `extensions/lib/bootstrap-core.ts`.
- Factory job ids and `job.json` ids are validated, malformed session JSONL lines are skipped, and `job egm import` requires a regular file; the dashboard checks the loopback `Host`, confines files by realpath, validates job ids, and sends `nosniff`.
- Skill harness pointer updated to `docs/pi.html` via `scripts/adapt-pi.mjs`; `scripts/sync-upstream.sh` adapts in staging and swaps vendored trees only on success.
- Goldfish prompt/severity/report helpers and dashboard listing/containment helpers extracted into pure modules with direct unit tests; severity tally now also recognizes bold `**Severity:** Level` markers.
- `egm_goldfish` retries a reviewer child whose exit shows a provider rate limit (HTTP `429` with rate-limit wording, or provider code `1302`) exactly once, inside the same tool call, before reporting it as failed. The retry runs alone: every first attempt finishes, then each rate-limited reviewer waits `EGM_GOLDFISH_RETRY_BACKOFF_MS` (new, default `30000` ms) and is rerun one at a time with the same prompt, tools, timeout and abort signal. When the retry fails too, the report keeps the first attempt's stderr tail; the report, the tool result and `details` say which reviewers were `retried once after a rate limit`. Timeouts, aborts, spawn failures and other errors are not retried.
- `egm_goldfish` reviewer children run in JSON mode (`--mode json --no-session`) with per-reviewer token usage; `tools` and `maxToolCalls` narrow and cap child tool calls via a guard extension; `async: true` returns a handle and wakes the session when the pass finishes.

## [0.2.0] - 2026-12-09

### Added

- Artifact generation: the vendored design-system template (`artifacts/_template.html` — five palettes including `dusk`, light/dark modes, Chart.js and Mermaid theming, print stylesheet) and delegation of dashboards, reports and visual explainers to the `artifact-forger` subagent instead of building them inline.
- `egm_goldfish` accepts a `slug`, so findings reports land in the per-design directory of the structured layout; `egm_bootstrap` reports move under `egm/bootstrap/`.
- `egm_ask` options may be plain strings or `{title, description}` objects.
- `docs/` published as four OKF-HTML v0.1 documents (self-contained, `file://`-safe, `okf:` metadata recording honest provenance).
- npm publish readiness: `files` whitelist, package keywords, npm-first install instructions.
- Software factory (`factory/`, v0.3.0) installed and adapted to this repository's checks, with project notes for the step agents.

### Changed

- Structured artifact layout `<artifact-dir>/egm/<slug>/` is the default; `EGM_ARTIFACT_LAYOUT=flat` restores the flat layout.
- Document storage: cataloged docs are Markdown by default per OKF v0.3; the existing OKF-HTML documents stay as per-document exceptions and OKF-HTML is an export target. The four `docs/*.md` files were converted to `docs/*.html`, so links pointing at them changed extension.
- The artifact agent was renamed `artifact-forge` → `artifact-forger` and the skills' trigger rules now point at the sibling `pi-artifact-forger` package.
- README install section documents how agents are resolved (vendored under `agents/`, read from the package root at runtime) next to the npm, git and dev-clone paths.

## [0.1.0] - 2026-11-23

### Added

- EGM port for Pi: `/egm-brainstorm`, `/egm-draft`, `/egm-review`, `/egm-review-loop`, `/egm-resolve`, `/egm-drift-report`, and `/egm-bootstrap` skills, vendored from `google/elephant-goldfish-model` @ `a8380ab` (Apache-2.0).
- Pi extension (`egm-core.ts`) registering the harness-specific tools:
  - `egm_ask` — single-select interactive gate (2–8 options, `(Recommended)` markers stripped; native SelectList in the TUI, plain-chat fallback headless).
  - `egm_goldfish` — zero-context reviewer fan-out as read-only `pi --print` subprocesses, parallel execution, consolidated findings report.
  - `egm_bootstrap` — recursive EGM contract `README.md` bootstrapping (BFS discovery, >15-directory safety gate, parallel workers, final verification pass).
  - `egm_state` — durable, branch-aware review pipeline state that survives compaction and branching.
- Reviewer persona library (`zoom_out`, `design_critic`, `comprehension`, `structural`, `style`, `synthesizer`, `codebase_details`, `implementation_readiness`, `bootstrap_orchestrator`) and document standards (feature-spec, Heilmeier, implementation-readiness, re-implementation, zoom-out).
- Structured artifact layout: per-design artifact directories (`<artifact-dir>/egm/<feature-slug>/`), `EGM_ARTIFACT_LAYOUT=flat` escape hatch.
- Artifact generation: briefs, drafts, and reports are written to files and the session is notified of the path — large content never floods the chat.
