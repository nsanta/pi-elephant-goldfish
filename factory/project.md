# Project notes for the factory

The factory's agents read this file. Each role reads its own section, and what
it says there adds to the role's prompt. Keep it short: paths, names and rules
a reviewer or the approver can act on. Delete a section you don't need.

The model of each step (intake, spec, builder, the code reviewer per risk tier,
ux, ui, security, approver) lives in `factory/config.json`: show and change it
with `factory/bin/job models` or `/factory models`, never by hand.

## What this project is

- `pi-elephant-goldfish`, an npm `pi-package` for the Pi coding agent that ports Google's Elephant-Goldfish Model: the user's session (the Elephant) drafts a design document, and fresh zero-context `pi --print` children (Goldfish) judge it. For Pi users who want design reviews inside the agent.
- What it ships: one extension (`extensions/egm-core.ts` for `egm_ask` and `/egm-version`; `extensions/lib/` for `egm_goldfish`, `egm_bootstrap`, `egm_state` and the seven `/egm-*` commands), seven skills (`skills/egm-*/SKILL.md`), reviewer personas (`agents/*.md`) and document standards (`resources/document_standards/`).
- No user interface: a library/agent tool. Its only screen is `egm_ask`, a SelectList that is pi's own `@earendil-works/pi-tui` component. Intake never rates a change `ui`.
- No build step: pi loads the `.ts` sources directly. The checks are `factory/checks.sh` (`npm ci`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run check:content`).
- Out of bounds for a job: hand edits to vendored content (see Design review), a new runtime dependency, npm-publish changes (`package.json` `files`, `version`, `CHANGELOG.md`) that the issue didn't ask for, and rewriting `artifacts/_template.html` or an existing `artifacts/*.html`.
- `factory/bin/`, `factory/dashboard/`, `factory/VERSION` are the factory's own files: a job leaves them alone.

## Security hot spots

Nothing here does auth, network, payments or webhooks: model access and credentials belong to pi. Review these seams:

- `extensions/lib/goldfish.ts` and `extensions/lib/worker-run.ts` spawn `pi --print --no-session --tools <list>` children with an argv array, never a shell. Goldfish reviewers get `read,grep,find,ls`; bootstrap workers `read,grep,find,ls,write,edit` (they write contract `README.md` files). A wider tool list, a shell, or dropping `--no-session` is a Blocker.
- Zero context: a child is told only its persona and standard paths, the target document and the caller's `goldfishContext` reading list, nothing from the parent conversation. `extensions/lib/paths.ts` resolves those paths (absolute, or relative to the workspace root). A change that passes session history to a child, or resolves a path the caller didn't name, is a security regression.
- `extensions/lib/artifact-dir.ts`: the artifact directory comes from `EGM_ARTIFACT_DIR` or the `EGM artifact directory:` marker line in the workspace's `AGENTS.md`/`CLAUDE.md`, which is untrusted project text. File names are cut to a basename and slugs normalized (`normalizeFeatureSlug`); a change that lets `outputFileName`, a slug or a marker value write outside the artifact directory is a Blocker.
- `extensions/lib/bootstrap.ts` and `extensions/lib/bootstrap-core.ts`: the >15-directory safety gate (`approved: true` only after an explicit answer through `egm_ask`), the `IGNORED_DIRS` list (`.git`, `.antigravity`, `node_modules`, `venv`, `.venv`, `dist`, `build`, `third_party`), the write guard (`bootstrap-guard.ts`) and the final verification pass. Removing or bypassing any of them is a Blocker.
- `extensions/lib/state.ts`: pipeline state as session entries: compact JSON only, never credentials, tokens or document bodies.
- `scripts/sync-upstream.sh` and `scripts/adapt-pi.mjs` are dev-only: they copy from a local clone and run `node`. No network, no `eval`.

## Design review

- Upstream policy: "No harness gets a fork of the skill text." `skills/*/SKILL.md` bodies, `agents/` and `resources/` are vendored from `google/elephant-goldfish-model` @ `a8380ab`; the only allowed differences are the scripted adaptations in `scripts/adapt-pi.mjs` (run by `scripts/sync-upstream.sh`). Never hand-edit a vendored file: change the adaptation script. `tests/unit/adaptation.test.ts` byte-compares the vendored skills with the script's output. A spec that edits `skills/*/SKILL.md`, `agents/` or `resources/` directly is a Blocker.
- Harness-specific behavior lives in `extensions/`, `docs/pi.html` and the `pi` field of `package.json`.
- Host packages (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`) are `peerDependencies` only, all `*`, never in `dependencies` and never vendored (`tests/unit/manifest.test.ts`). The package has no runtime `dependencies`: adding one is a Blocker unless the spec names it and why the host can't provide it. `devDependencies` is exactly `typescript`, `vitest`, `oxlint` and `oxfmt`.
- Architecture docs: `PLAN.md` (port architecture and decisions), `docs/architecture.html` (extension internals, tool by tool), `docs/pi.html` (harness guide: delegation mapping, bootstrap, known limits), `UPSTREAM.md` (provenance and sync), `TESTING.md` (test tiers and the recorded evidence).
- Spec style (maintainer ruling, 2026-12-08): a spec may cite existing paths as context and as conventions to reuse (the spec template's Context asks for them); it must not prescribe line numbers or literal edits. The Goldfish prompt's "must not name files" means the latter; an open pass-2 finding on this point alone is not a reason to escalate.
- Artifact-first: briefs, drafts, stage reports and bootstrap reports are files, never chat dumps. Structured layout is the default (`<artifact-dir>/egm/<feature-slug>/`, `<artifact-dir>/egm/bootstrap/`); `flat` is the legacy escape hatch (`EGM_ARTIFACT_LAYOUT=flat` or an `EGM artifact layout: flat` marker line). Every skill header carries the layout guidance (unit-tested), so a layout change moves `extensions/lib/artifact-dir.ts`, the header in `scripts/adapt-pi.mjs` and README's Configuration table together.
- Human gates: skills pause at explicit single-select gates (`egm_ask`, 2–8 options) and fall back to plain chat in RPC/print mode. A spec that removes a gate, or lets a review proceed without the human decision the skill asks for, is a Blocker.
- Long reviews persist state through `egm_state` (durable session entries, read back from the current branch only): pause, resume, compaction and branching stay safe.
- Timeouts and concurrency are env knobs with documented defaults (README, Configuration): `EGM_GOLDFISH_TIMEOUT_MS`, `EGM_GOLDFISH_MAX_CONCURRENT`, `EGM_BOOTSTRAP_TIMEOUT_MS`, `EGM_BOOTSTRAP_MAX_CONCURRENT`. Changing a default is a behavior change: the spec updates the README table and `CHANGELOG.md`.
- Docs: `docs/` is Markdown by default (OKF v0.3). The existing OKF-HTML documents are per-document exceptions, and OKF-HTML is an export target, not a storage format for new docs. A new concept records provenance (`generated.by`, `generated.at`); no `stale_after` without a known review cycle.
- Release: `EGM_VERSION` in `extensions/egm-core.ts` equals `package.json` `version` (unit-tested); `CHANGELOG.md` follows Keep a Changelog.
- Done: `bash factory/checks.sh` is green (`npm ci`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run check:content`; `tests/integration` is env-gated and never part of the gate). A change to the extension runtime (spawning, artifacts, state, tools) adds or updates an evidence row in `TESTING.md` and says whether `EGM_E2E=1 npx vitest run tests/integration` was run; interactive TUI flows are checked against the lists in `skills/*/TEST.md`.

## Always escalate when

- A diff touches vendored content (`skills/*/SKILL.md` bodies, `agents/`, `resources/`) or `scripts/adapt-pi.mjs` / `scripts/sync-upstream.sh`.
- The zero-context contract changes: a child's tool list, `--no-session`, what a child is told, or `extensions/lib/paths.ts` resolution.
- The `egm_bootstrap` safety gate, `IGNORED_DIRS` or final verification pass changes.
- Artifact directory or layout resolution changes (`extensions/lib/artifact-dir.ts`), or `AGENTS.md` gains or loses an EGM marker line.
- `package.json` `files`, `peerDependencies`, `devDependencies`, a `dependencies` entry, a version bump, or `CHANGELOG.md`.
- An env default in README's Configuration table changes, or a documented limit is raised.
- `artifacts/_template.html` or an existing `artifacts/*.html` is rewritten.
- `tests/integration` or its `EGM_E2E` gate changes, or a test in `tests/unit/adaptation.test.ts` or `tests/unit/manifest.test.ts` is deleted or weakened.
- A license or provenance notice changes: `LICENSE`, `UPSTREAM.md`, the Apache-2.0 and "not a Google product" statements in README.
