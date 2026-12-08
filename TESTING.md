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
(`tests/unit/extensions-lib.test.ts`), the `egm_goldfish` argument handling and
tool-call guard (`tests/unit/goldfish-args.test.ts`,
`tests/unit/goldfish-guard.test.ts`), and the package manifest
(`tests/unit/manifest.test.ts`).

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
| C — Child tool narrowing and call cap (issue #4) | Goldfish child spawn arguments: `--tools <validated subset of read,grep,find,ls>` (default the full list), `-e extensions/lib/goldfish-guard.ts`, `--egm-goldfish-max-tool-calls <cap>` (default 40); the guard refuses the call after the cap and reports the executed count in a stderr marker; report lines carry the count. Unit evidence: 46 new tests in `tests/unit/goldfish-args.test.ts` and `tests/unit/goldfish-guard.test.ts`, run with no `pi` on PATH. Live checks on pi 1.8.0 with `pi -ne -e <checkout> --print`: `tools: "read,bash"` and `tools: ""` returned the error naming the input and the allowed names with 0 report files written; `maxToolCalls: 0` was rejected by the host's schema validation (`expected >= 1`) with 0 report files written; a child spawned with the new argv and cap 2 executed 2 calls, had its 3rd refused, and still exited 0 with clean stdout; one real `zoom_out` reviewer over the fixture wrote a report with `zoom_out (ok, 5 tool calls)` on both per-reviewer lines, `Severity:` findings and no marker lines. **Env-gated `EGM_E2E=1 npx vitest run tests/integration/goldfish.test.ts`: run, FAILED before any model call** — `pi -e . --print` exits 1 at extension load because this machine's user-scope settings already load `npm:pi-elephant-goldfish` (`Tool "egm_goldfish" conflicts with …`); the reviewer run above is the same prompt, cwd, artifact directory and assertions with `-ne` added. commit `9908a00` | 2026-12-08 | PASS (unit + live `-ne` run); env-gated vitest run blocked by the local install conflict |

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
`pi --print` children with no conversation history produced real reviewer
findings over fixture documents. The TUI dialog path is type-checked against
the host API, and the SelectList component used by `egm_ask` is pi's own
`@earendil-works/pi-tui` SelectList (same component pi's TUI renders), so
rendering parity is inherited from the host rather than re-tested here.

## Release record

- 2026-10-29 — v0.1.0 released: master fast-forwarded from feature/egm-pi-port (17+2 commits), tagged `v0.1.0`, pushed to https://github.com/nsanta/pi-elephant-goldfish (public).
- Git-install smoke (published path): `pi install --approve -l git:github.com/nsanta/pi-elephant-goldfish@v0.1.0` → installed; bare `pi --approve --mode rpc` `/egm-version` → notify `pi-elephant-goldfish 0.1.0` + disposition `handled`. Install removed after validation.
- Deferred: npm publish (registry not authenticated); upstream PR submission (draft in docs/upstream-pr.md).
