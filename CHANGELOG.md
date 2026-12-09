# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `egm_goldfish` accepts optional `thinking` and `model` arguments that set every reviewer child's thinking level (`--thinking <level>`, one of off, minimal, low, medium, high, xhigh, max) and model (`--model <value>`). An invalid level is rejected before `pi` is located or any child is spawned. Without the arguments each child inherits the calling session's settings, as before.

- `egm_goldfish` retries a reviewer child whose exit shows a provider rate limit (HTTP `429` with rate-limit wording, or provider code `1302`) exactly once, inside the same tool call, before reporting it as failed. The retry runs alone: every first attempt finishes, then each rate-limited reviewer waits `EGM_GOLDFISH_RETRY_BACKOFF_MS` (new, default `30000` ms) and is rerun one at a time with the same prompt, tools, timeout and abort signal. When the retry fails too, the report keeps the first attempt's stderr tail; the report, the tool result and `details` say which reviewers were `retried once after a rate limit`. Timeouts, aborts, spawn failures and other errors are not retried.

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
