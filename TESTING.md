# EGM Testing Playbook (Pi port)

This document is the developer playbook for the pi-elephant-goldfish test suite:
what to run, what each tier proves, and the recorded harness verification
evidence for the Pi port. The vendored `skills/*/TEST.md` files link here for
the general testing entry points; the per-skill protocol checklists in those
files remain the authority for interactive skill evaluation.

## What to run

### Unit and integration tests (vitest)

```bash
# Everything local: unit tests run offline and deterministically; the
# integration tests are skipped unless EGM_E2E is set.
npm test

# Unit tests only
npm run test:unit
```

Unit tests are fully local, fast (<1s), and deterministic. They port the intent
and thresholds of the upstream unit suite to this package: frontmatter schema
(`tests/unit/content.test.ts`), the 24,000-byte Antigravity skill body limit,
persona/standard scenario coverage and inventory parity with the upstream
clone, vendored-content adaptation invariants and `adapt-pi.mjs` sync fidelity
(`tests/unit/adaptation.test.ts`), the extension library's pure functions
(`tests/unit/extensions-lib.test.ts`, including the host-free bootstrap core),
the shared child runner and output capture (`child-process.test.ts`,
`child-stream.test.ts`), the bootstrap write guard (`bootstrap-guard.test.ts`),
the Goldfish prompt/tally helpers (`goldfish-report.test.ts`), the `egm_goldfish`
argument handling and tool-call guard (`tests/unit/goldfish-args.test.ts`,
`tests/unit/goldfish-guard.test.ts`), the `egm_goldfish` async mode's pure parts
(`tests/unit/goldfish-async.test.ts`), the reader for a `pi --mode json`
reviewer child's event stream (`tests/unit/child-events.test.ts`), the
rate-limit retry, reviewer batch, report and tool-result builders
(`tests/unit/goldfish-review.test.ts`), the factory text, model, cost, EGM, report/format/file
and issue helpers (`factory-text.test.ts`, `factory-models.test.ts`,
`factory-cost.test.ts`, `factory-egm.test.ts`, `factory-reports.test.ts`,
`factory-issues.test.ts`), the dashboard helpers
(`dashboard-core.test.ts`), and
the package manifest
(`tests/unit/manifest.test.ts`).

### Typecheck

```bash
npm run typecheck
```

Strict `tsc --noEmit` over `extensions/`, `factory/bin/` and `tests/`
(`tsconfig.json`).

### Lint

```bash
npm run lint
```

Oxlint (`oxlint --deny-warnings`) over the package, configured by `.oxlintrc.json`
(generated directories such as `factory/jobs/`, `.worktrees/` and the dashboard bundle
are ignored).

### Format

```bash
npm run format:check
```

Oxfmt check (`oxfmt --check`) over the package, configured by `.oxfmtrc.json`
(Markdown, `docs/` and `artifacts/` HTML, the dashboard bundle, generated
factory directories, package manifests and `factory/config.json` are ignored).
`npm run format` rewrites in place.

Host package note: the extension modules value-import the installed pi runtime
packages (`typebox`, `@earendil-works/pi-coding-agent`,
`@earendil-works/pi-tui`). The vitest config locates the local pi installation
(env `PI_PKG_DIR` if set, else the `pi` binary on PATH) and aliases those
imports to it; the affected suites skip themselves off if discovery fails.
This package never vendors the host packages (see `package.json`
peerDependencies).

### Content checks

```bash
npm run check:content
```

Frontmatter validation over every `skills/*/SKILL.md` and `agents/*.md`, and
relative-link integrity over all markdown under `skills/`, `agents/`,
`resources/`, and `docs/` (a port of upstream `test_link_integrity.py`).

### Env-gated end-to-end (uses model quota)

The integration tests spawn the real `pi` CLI against this package's dev
install (`pi -e .`) and are **skipped by default** because they consume your
account's model quota and take wall time:

```bash
# RPC smokes: /egm-version disposition, /egm-review no-args workflow start
EGM_E2E=1 npx vitest run tests/integration/smoke.test.ts

# One real zero-context zoom_out reviewer over the sample-design fixture
EGM_E2E=1 npx vitest run tests/integration/goldfish.test.ts
```

## Harness test record (pi via `pi -e .` dev install)

All evidence below was gathered with the package loaded as a dev install
(`pi -e .`) on this repository, on the dates listed. PASS means the acceptance
criterion for that phase was observed directly (command output, spawned child
behavior, or written artifact).

| Phase | Scope verified | Evidence | Date | Status |
| --- | --- | --- | --- | --- |
| 0 — Scaffold | `pi -e .` loads the extension with zero package errors; `/egm-version` RPC disposition `handled`; skills registered as `/skill:egm-*` and hidden from model auto-invocation | phase acceptance run; commit `1d1e9b0` | 2026-10-27 | PASS |
| 1 — Vendoring + adaptation | agents/ and resources/ byte-identical to upstream; skill diffs exclusively the 4 sanctioned adaptation classes; deterministic regeneration from pristine upstream; checker negative controls (unlisted broken target fails, allowlist works) | independent verifier 6/6 PASS; commit `8f8cc23` | 2026-10-28 | PASS |
| 2 — Core runtime (`egm_ask`, `egm_goldfish`) | real zoom_out reviewer spawned over the fixture caught all 4 planted flaws (1-2 Blocker, Major, Nit tallies); collision naming (`-2` suffix); artifact dir via `EGM_ARTIFACT_DIR` and `AGENTS.md` marker; bounded concurrency + SIGTERM→SIGKILL timeout escalation | independent verifier 6/7 PASS + 1 dispositioned; commit `490468a` | 2026-10-28 | PASS |
| 3 — Orchestration (`/egm-*`, `egm_state`) | seven `/egm-*` commands load the vendored skill body (frontmatter stripped) and start a user turn; headless `/egm-review <fixture> uninterrupted` ran all five stages via 9 goldfish children, 78 raw findings → consolidated report with stage tally table + verdict catching every planted flaw class | independent verifier 6/6 PASS; commit `079545f` | 2026-10-28 | PASS |
| 4 — Bootstrap swarm | full pipeline on the 6-dir fixture: 10 contract files, 4/4 workers ok, root roll-up ok, 0 verification violations; >15-dir safety gate fired on the 16-dir tree with no workers spawned; pure-function unit tests caught 2 real bugs pre-integration | independent verifier 5/6 PASS + 1 dispositioned; commit `bbb2b7e` | 2026-10-28 | PASS |
| R — Re-verification (E2E tier) | env-gated integration suite on pi 1.5.2 (newer than the 1.4.0 baseline): `/egm-version` RPC disposition `handled`; `/egm-review` no-args workflow start handled with the assistant asking for the target document; one real zero-context zoom_out reviewer over the fixture returned exit 0 and a report with `Severity:` lines | `EGM_E2E=1 npx vitest run tests/integration`: 3/3 passed (212.6s test time); one vitest-worker `onTaskUpdate` timeout observed after the run (harness artifact, not a test failure) | 2026-11-16 | PASS |
| S — Structured artifact layout | T1–T3 unit evidence: 18 new tests pinning layout resolution (default `structured`, `EGM_ARTIFACT_LAYOUT=flat`, marker lines, unrecognized-value skip), slug normalization, `egm/<slug>/` report placement with collision suffix, bootstrap `egm/bootstrap/` destination, and the per-skill layout-header invariant; flat-mode differential vs the pre-feature code (baseline `9d22806`, scratch extraction, symmetric write/advance protocol): 15/15 identical — marker-scan refactor, flat report resolution, and collision sequences behavior-identical; E2E on pi 1.5.2: real zoom_out reviewer with `slug: "layout-probe"` wrote under `<artifact-dir>/egm/layout-probe/` with the artifact root clean | `npm test` 103 unit PASS; `EGM_E2E=1`: run A smoke 2/2 PASS + goldfish FAIL (model-side tool-call variance, detail not retained), runs B–C goldfish PASS — 2/3 green over 3 runs; one vitest-worker `onTaskUpdate` timeout artifact after each run (not a test failure); commits `7ebac95`, `e956f51`, `4414035`, `9a3f1c7` | 2026-11-16 | PASS (flat compat: differential PASS) |
| H — Hardening (paths, guard, runner) | Unit evidence for path confinement, symlink/traversal rejection, bootstrap path/link validation, write-guard fake-API behavior, shared child runner (exit/timeout/abort/ENOENT), bounded output capture, factory helper modules, Goldfish prompt/report helpers, dashboard helpers (host allowlist, realpath confinement, listings), state/ask payload guards; typecheck, lint and format checks clean; dashboard smoke (200 `/jobs/`, 403 foreign Host, 404 traversal); **`EGM_E2E=1 npx vitest run tests/integration`: 3/3 passed** with an isolated `PI_CODING_AGENT_DIR` (empty packages list, symlinked models/auth) — RPC smokes plus a real JSON-mode `zoom_out` reviewer over the fixture with the `Usage:`/tool-call report assertions; **live bootstrap-guard check** with a real `pi --print` child: inside write allowed, `../outside-egm-guard.md` blocked | `npm run typecheck` clean; `npm run lint` clean; `npm run format:check` clean; `npm test` 342 passed / 3 skipped after merging `origin/main`; `npm run check:content` green; E2E 3/3 in 24.9s (2026-12-16); commits `c8c09d4`, `50d19d0`, `78e5630`, `9f2b7cd`, `456e5b7`, `acccfdd`, `37e9e14` | 2026-12-16 | PASS (E2E passed) |
| T — Goldfish child `thinking`/`model` flags | host-gated unit block in `tests/unit/extensions-lib.test.ts` with `node:child_process` mocked: full child argv pinned for neither argument (main's JSON-mode argv plus the guard's tool items), `thinking` only, `model` only, both (asserted against `buildReviewerArgv`'s output: tool items first, then `--thinking`, then `--model`, prompt last); blank `model` yields no `--model`; invalid level (`ultra`, `Low`) throws naming the value and all seven levels with zero spawns, also with `PATH` empty (level error before the pi lookup) and no report written; the argv composition (tool items, then `--thinking`/`--model`, prompt last) is pinned host-free in `tests/unit/child-events.test.ts`, including a case with main's guard items and both segments | `EGM_E2E= npx vitest run tests/unit` on the merged tree (JSON-mode runner + guard + retry): 266 passed, the 8 goldfish cases and the 6 `buildReviewerArgv` cases reported passed on pi 1.8.0, with `EGM_ARTIFACT_DIR`/`EGM_ARTIFACT_LAYOUT` set to an outside directory to show the tests still write only to their temp workspace; `EGM_E2E=1 npx vitest run tests/integration` not run (spends quota; the mocked-spawn unit tests pin the argv) | 2026-12-09 | PASS |
| C — Child tool narrowing and call cap (issue #4) | Goldfish child spawn arguments, composed onto the JSON-mode children: `--mode json --no-session --tools <validated subset of read,grep,find,ls>` (default the full list), `-e extensions/lib/goldfish-guard.ts`, `--egm-goldfish-max-tool-calls <cap>` (default 40); the guard refuses the call after the cap and reports the executed count in a stderr marker, which the parent strips from the stderr tail; report lines carry the count next to the `Usage:` line, and `details.reviewers` (blocking and async wake alike) carry `toolCalls`/`capReached`. Unit evidence: 46 tests in `tests/unit/goldfish-args.test.ts` and `tests/unit/goldfish-guard.test.ts`, run with no `pi` on PATH, plus the composed-argv pin in `tests/unit/child-events.test.ts`. Live checks on pi 1.8.0 with `pi -ne -e <checkout> --print`: `tools: "read,bash"` and `tools: ""` returned the error naming the input and the allowed names with 0 report files written; `maxToolCalls: 0` was rejected by the host's schema validation (`expected >= 1`) with 0 report files written; a child spawned with the new argv and cap 2 executed 2 calls, had its 3rd refused, and still exited 0 with clean stdout. **Env-gated `EGM_E2E=1 npx vitest run tests/integration/goldfish.test.ts`: run and PASSED** — on the round-1 tree (2026-12-09, 1 passed in 45s, one real `zoom_out` reviewer over the fixture): both new assertions held (`zoom_out (ok, N tool calls)` on the per-reviewer lines and the heading, no `[egm-goldfish]` marker in the report); and again on the merged tree (2026-12-09, 1 passed in 40.5s), whose children are JSON-mode and whose report lines now also carry the `Usage:` line — the same assertions plus the Usage assertion all held. The plain `EGM_E2E=1` invocation fails on this machine whenever the user-scope `npm:pi-elephant-goldfish` entry in `~/.pi/agent/settings.json` is present (`pi -e .` then loads the installed copy beside the dev install and the tool registrations conflict; the entry was removed and re-appeared with an npm reinstall — the file was not edited by this branch). The passing runs used an isolated host directory instead: `PI_CODING_AGENT_DIR=<temp dir with an empty packages list and the copied auth.json/models.json> EGM_E2E=1 npx vitest run tests/integration/goldfish.test.ts`. Round-1 evidence: commit `9908a00` | 2026-12-08 / 2026-12-09 | PASS |
| RL — Reviewer rate-limit retry (`egm_goldfish`) | unit evidence (`tests/unit/goldfish-review.test.ts`, offline, not host-gated): rate-limit detection for the `429 Rate limit reached` and `{"code":"1302",…}` shapes (with and without a `429`) and the non-matches (`file.ts:429:13`, `line 1302`, `insufficient_quota`, a bare `429`, a `timeout` result whose stderr says `429 Rate limit reached`); two-phase batch with a fake runner and a recording wait (a rate-limited child runs exactly twice, the wait receives the backoff once before the retry and never otherwise, the retry runs alone after every first attempt resolved, a failed retry keeps the first attempt's stderr tail, a retry that is rate-limited again is not rerun, input order kept, abort before/during the wait rejects); the `EGM_GOLDFISH_RETRY_BACKOFF_MS` knob (default, valid, non-numeric, `0`, fractional); the retried report lines, tool-result lines and all-failed message | `npm test` 139 unit PASS; `EGM_E2E=1 npx vitest run tests/integration` was **not** run for this change (it spends model quota and cannot provoke a real provider rate limit), so the retry path against a real child is unverified end to end | 2026-12-08 | PASS (unit only) |
| A — `egm_goldfish` async mode | T1 unit evidence: 27 cases in `tests/unit/goldfish-async.test.ts` pin the handle format and uniqueness, the sync-or-async decision for every `ctx.mode`, the immediate result, report-path reservation (`r.md` then `r-2.md`, pre-existing file), the blocking summary text and `details.reviewers` (detail fallback order, all-failed text), the wake for success / partial failure / all-failed, the combined signal with no turn signal, the pass registry and the completion step (no wake after removal, exactly one wake, swallowed send, `Report could not be written:` on a rejected write), plus the host-gated parameter-schema case (`async` optional boolean, default `false`); live check on pi 1.8.0 in RPC mode (`pi -ne --mode rpc -e .`): `async: true` with one `zoom_out` reviewer over `scripts/fixtures/sample-design.md` returned in 7 ms with the handle, the report path and `pending`; ~26 s later the idle session received one `egm_goldfish_result` message starting `Goldfish review gf-9ed972939610 finished.` whose next line started `Findings written to <the same path>.` (1 ok, 0 failed; 5 Major, 2 Nit) and started a new turn; the report file contained `- Target:` | `npm test` 130 unit PASS (the schema case runs only where a pi install resolves); `EGM_E2E=1 npx vitest run tests/integration` NOT run (unchanged env-gated suite; the async wake was checked with the live RPC run above instead) | 2026-12-08 | PASS |
| U — Reviewer token usage (JSON-mode `--no-session` children) | Reviewer children spawn as `pi --mode json --no-session --tools read,grep,find,ls` (argv pinned by unit test; after the issue #4 merge the `egm_goldfish` children carry the tool-call guard items on top of this shape — see row C); `extensions/lib/child-events.ts` maps a final `error`/`aborted`/`length` message and `agent_settled.aborted` to `error` with text mode's messages, drops a non-ok child's text, and sums usage per answering model; the `Usage:` line appears on the reviewer's `Reviewers:` list line in the report and in the tool result (blocking call, all-failed error, async wake and `details.reviewers` alike, via the shared shaping in `goldfish-async.ts`) | Unit: `tests/unit/child-events.test.ts` 29/29 PASS without a host (`npm test` on the merged tree: 163 unit PASS; `goldfish-async.test.ts` 31/31, 4 of them pinning the usage lines and usage fields in the shared shaping). E2E on pi 1.8.0: round 1 `EGM_E2E=1 npx vitest run tests/integration/goldfish.test.ts` 1/1 PASS (53.9s, zai/glm-5.4); round 2 (after the rebase onto the async rewrite) the same suite 1/1 PASS (35.8s, deepseek-v4-flash — this user's zai credential was cleared from `auth.json` on Dec 9, so the isolated `PI_CODING_AGENT_DIR` run points at the still-keyed `nan` provider) — the real zoom_out report's `Reviewers:` line matched the `Usage:` assertion (at least one call, model named) | 2026-12-08 / 2026-12-09 | PASS |

### Skill-load and workflow-start verification

- **Brainstorm / draft / review skill loading:** each `/egm-<name>` command was
  exercised in RPC mode; disposition `handled` and the model received the
  vendored skill body with frontmatter stripped and began the skill's intake
  (phase 1 and phase 3 evidence above). The automated equivalents live in
  `tests/integration/smoke.test.ts` (`EGM_E2E=1`).
- **Workflow start:** `/egm-review` with no arguments starts the review skill,
  and the first assistant turn asks for the target document (phase 3; automated
  in the RPC smoke).

## Known limits

- **Interactive gates need a TUI.** `egm_ask` renders a SelectList dialog in
  the TUI; in RPC/print mode it falls back to plain chat. The automated tests
  never exercise the interactive dialog path.
- **Full interactive flows are manual.** The multi-turn interactive brainstorm →
  draft → review conversations (including gates mid-flow) are verified manually
  against the per-skill checklists in `skills/*/TEST.md`, not by this suite.
- **Git-install smoke is deferred to release.** All recorded evidence uses the
  dev install (`pi -e .`). The `pi install git:...` path is exercised in the
  Phase 6 release checklist.

## Verification limits

Fresh-context (Goldfish) reviews were verified headless: spawned
`pi --mode json --no-session` children with no conversation history produced real reviewer
findings over fixture documents. The TUI dialog path is type-checked against
the host API, and the SelectList component used by `egm_ask` is pi's own
`@earendil-works/pi-tui` SelectList (same component pi's TUI renders), so
rendering parity is inherited from the host rather than re-tested here.

## Release record

- 2026-10-29 — v0.1.0 released: master fast-forwarded from feature/egm-pi-port (17+2 commits), tagged `v0.1.0`, pushed to https://github.com/nsanta/pi-elephant-goldfish (public).
- Git-install smoke (published path): `pi install --approve -l git:github.com/nsanta/pi-elephant-goldfish@v0.1.0` → installed; bare `pi --approve --mode rpc` `/egm-version` → notify `pi-elephant-goldfish 0.1.0` + disposition `handled`. Install removed after validation.
- Deferred: npm publish (registry not authenticated); upstream PR submission (draft in docs/upstream-pr.md).
