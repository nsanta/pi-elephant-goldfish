# pi-elephant-goldfish

**Elephant-Goldfish Model (EGM) for the Pi coding agent: draft specs with a deep-context Elephant, stress-test them with zero-context Goldfish reviewers.**

## What it is

A [Pi coding agent](https://github.com/earendil-works/pi-coding-agent) package that ports the
[Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model) (EGM), Google's
spec-driven design workflow: your main session (the **Elephant**) drafts and refines design
documents, then spawns fresh, zero-context reviewer subagents (**Goldfish**) that judge the
document with no stake in it being good. All EGM content — skills, reviewer personas, and
document standards — is vendored verbatim from
[`google/elephant-goldfish-model`](https://github.com/google/elephant-goldfish-model) @ `a8380ab`
(Apache-2.0; not an officially supported Google product). The concept comes from
[Dave Rensin's original essay](https://medium.com/@drensin/elephants-goldfish-and-the-new-golden-age-of-software-engineering-c33641a48874).

## Features

### Skills (one `/egm-*` command each)

| Command | Skill | Purpose |
| --- | --- | --- |
| `/egm-brainstorm` | `skills/egm-brainstorm` | Interactive ideation: drills into a half-baked concept one question at a time, then writes a consolidated `concepts_brief.md`. |
| `/egm-draft` | `skills/egm-draft` | Drafts a design document section-by-section from a concepts brief, with a human gate after each section. |
| `/egm-review` | `skills/egm-review` | Runs the five-stage Goldfish review protocol on a design document (stages 5→9, consolidated report + verdict). |
| `/egm-review-loop` | `skills/egm-review-loop` | Antagonistic review loop against a document standard until findings converge. |
| `/egm-resolve` | `skills/egm-resolve` | Resolves Goldfish findings (CONTEST / ESCALATE / PROPOSE FIX / DECLINE) into approved document edits. |
| `/egm-drift-report` | `skills/egm-drift-report` | Detects drift between design documents and the code as it actually is. |
| `/egm-bootstrap` | `skills/egm-bootstrap` | Bootstraps EGM contract `README.md` files across a repository subtree (BFS discovery, safety gate, parallel workers, verification). |

### Tools (harness-specific mechanisms, registered by the extension)

| Tool | Upstream mechanism | What it does on Pi |
| --- | --- | --- |
| `egm_ask` | `ask_question` gate | Single-select interactive gate (one question, 2–8 options; each option is a plain string or a `{title, description}` object, and `(Recommended)` markers are stripped); renders a native SelectList in the TUI, falls back to plain chat headless. |
| `egm_goldfish` | Antigravity `invoke_subagent` / Claude `Agent` / Codex `spawn_agent` | Spawns zero-context reviewers as read-only `pi --mode json` subprocesses, fans them out in parallel, and writes the consolidated report, with one `Usage:` line per reviewer, to the artifact directory. Callers can narrow the reviewers' `tools` to a subset of `read,grep,find,ls` and bound their tool calls with `maxToolCalls` (default 40: a child that hits the cap wraps up and writes its findings instead of being killed); each reviewer's report line shows its call count. |
| `egm_bootstrap` | Upstream `egm-bootstrap` recursive sub-orchestrator | Recursive directory documentation: discovery, >15-dir safety gate, partitioning, parallel read/write workers, JSON validation, root roll-up, final verification pass. |
| `egm_state` | Harness-review pause/resume pipeline state | Persists or returns the review pipeline state as durable, branch-aware session entries (survives compaction and branching). |

### Artifact-first behavior

Large content never floods the chat: briefs, drafts, stage reports, and bootstrap reports are
written as files (`concepts_brief.md`, `design_draft.md`, `*_report.md`, `bootstrap_report.md`)
and the session is notified of the path, then yields the turn.

### Reviewer token usage

Reviewer children run as `pi --mode json --no-session`: no session file is written, and the
extension reads each child's token usage back from its event stream. Every `egm_goldfish` report
carries one `Usage:` line per reviewer on that reviewer's own line of the `Reviewers:` list, and
the tool result repeats the same lines, so `grep "Usage:" <report>` lists every reviewer:

```
  - zoom_out (ok) — Usage: 50 calls, 217000 in, 1760000 cache, 86000 out, 510 s, model zai/glm-5.4, cost 0.123457
```

A reviewer that failed or timed out still gets its line, with whatever usage arrived before it
ended. The fields:

- `calls`: assistant messages, i.e. model requests.
- `in`: uncached input tokens.
- `cache`: cached input tokens read.
- `out`: output tokens, reasoning included.
- `s`: wall-clock seconds the parent observed for the child.
- `model`: the answering model as `provider/model` (a child that reports several models is
  summed under the first one).
- `cost`: pi's computed cost total — from pi's bundled price list, or the provider's billed cost
  when it reports one; omitted when 0.

`details.reviewers[]` in the tool result carries the same numbers as fields (`model`, `calls`,
`input`, `cacheRead`, `output`, `cost`, `seconds`) for callers that account programmatically.

## Install

Requirements: Pi >= 1.4.0 (tested against 1.4.0). Reviews spawn zero-context `pi --mode json`
children, so the `pi` binary must be on `PATH`.

From npm (recommended):

```sh
pi install npm:pi-elephant-goldfish
```

Or from the git repository:

```sh
pi install git:github.com/nsanta/pi-elephant-goldfish
```

Development, from a clone of this repository:

```sh
git clone <this-repo> && cd pi-elephant-goldfish
npm install
pi -e .
```

## Set up the agents (nothing to install)

### Why there is no step

Pi packages can ship **skills** but **not agents** — pi has no mechanism to install agents from a
package. [pi-artifact-forger](https://github.com/nsanta/pi-artifact-forger) works around that with
an `npm run install:agent` script that copies its agent into the user-global `~/.pi/agent/agents/`
directory. This package needs no such step: the personas under `agents/` are vendored **inside the
package** — seven Goldfish reviewer personas (`zoom_out`, `comprehension`, `design_critic`,
`implementation_readiness`, `structural`, `style`, `codebase_details`) plus the `synthesizer` and
`bootstrap_orchestrator` orchestrators — and the extension resolves every persona from the package
root at runtime (`extensions/lib/paths.ts`). Each spawned `pi --mode json` reviewer child is told to
read its persona file straight from the installed package, so npm, git, and local installs all
behave identically.

### What that means in practice

There is no `~/.pi/agent/agents/` copy to install, re-run after updates, or keep in sync:
installing or updating the package is installing or updating the agents — the personas that ship
in the installed package are exactly the ones your reviewers adopt. The vendored document
standards under `resources/document_standards/` resolve the same way.

## Quickstart

From a project directory with the package loaded:

1. **Brainstorm** — refine an idea into a reviewed concepts brief:

   ```
   /egm-brainstorm a background-job retry queue with dead-letter handling
   ```

   The Elephant drills in one question at a time, fans out six Goldfish lenses, and writes
   `concepts_brief.md` to the artifact directory.

2. **Draft** — turn the brief into a design document, section by section:

   ```
   /egm-draft concepts_brief.md
   ```

   You approve each section at a gate; the result lands in `design_draft.md`.

3. **Review** — stress-test the draft with zero-context Goldfish:

   ```
   /egm-review design_draft.md uninterrupted
   ```

   Five review stages run through parallel Goldfish children; each stage writes a `*_report.md`
   and the final consolidated report carries a 🔴 Blocker / 🟡 Major / 🟢 Nit tally table and a
   verdict. Resolve findings with `/egm-resolve goldfish_review_report.md`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `EGM_ARTIFACT_LAYOUT` | `structured` | Artifact arrangement: `structured` files each design's artifacts under `<artifact-dir>/egm/<feature-slug>/`; `flat` writes them directly in the artifact directory (legacy behavior). Also settable via an `EGM artifact layout: flat` line in `AGENTS.md`/`CLAUDE.md`. |
| `EGM_ARTIFACT_DIR` | working directory | Artifact root directory. Also settable via an `EGM artifact directory: <path>` line in `AGENTS.md`. |
| `EGM_GOLDFISH_TIMEOUT_MS` | `900000` | Timeout for each spawned Goldfish reviewer child. |
| `EGM_GOLDFISH_MAX_CONCURRENT` | `3` | Maximum number of Goldfish children running at once. |
| `EGM_GOLDFISH_RETRY_BACKOFF_MS` | `30000` | Wait before `egm_goldfish` reruns a reviewer child that died on a provider rate limit (one retry, run alone). Values below 1 fall back to the default. |
| `EGM_BOOTSTRAP_TIMEOUT_MS` | `900000` | Timeout for each spawned bootstrap worker child. |
| `EGM_BOOTSTRAP_MAX_CONCURRENT` | `3` | Maximum number of bootstrap workers running at once. |

**`egm_goldfish` `async` (optional argument, default `false`).** With `async: true` the call
returns at once with a handle, the report path and the pending reviewers; the reviewers keep
running in the background. When they finish, the session is woken with one message (`Goldfish
review <handle> finished.`) carrying the report path, `Reviewers: N ok, M failed`, the findings
tally, the failed reviewers and the handle. Timeouts and aborts are reported as in a blocking
call. The review is killed without a wake when you quit, reload or switch session. In `print`
and `json` sessions the review runs synchronously instead (the session ends with the turn). In
both modes a reviewer child that dies on a provider rate limit is retried once, alone, after
the `EGM_GOLDFISH_RETRY_BACKOFF_MS` backoff.

`EGM artifact directory:` in `AGENTS.md` — the upstream convention works unchanged: if the
project's `AGENTS.md` contains a line `EGM artifact directory: .dev/docs`, EGM writes its
artifacts there instead of the working directory.

By default the artifacts are arranged structurally, one folder per design:

```
<artifact-dir>/egm/
├── <feature-slug>/          # concepts_brief.md, design_draft.md, *_report.md
└── bootstrap/bootstrap_report.md
```

Agree on a short kebab-case `<feature-slug>` per design at the first gate and reuse it for
that design's brief, draft, and reports (pass it as `egm_goldfish`'s `slug` parameter).
Set `EGM_ARTIFACT_LAYOUT=flat` to restore the legacy flat layout.

### Reviewer child model and thinking level

These are `egm_goldfish` tool arguments, not environment variables. Each spawned
reviewer child is a fresh `pi --mode json --no-session` process, and without these
arguments it inherits the calling session's model and thinking level.

- `thinking`: one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, passed to
  every reviewer child as `--thinking <level>`. Omit it to inherit the session's level. Any
  other value is rejected before a child is spawned.
- `model`: the model every reviewer child runs on, as `provider/id` or any model pattern pi
  resolves, passed as `--model <value>`. Omit it to inherit the session's model. A `:<level>`
  suffix keeps pi's own shorthand meaning; an explicit `thinking` argument still wins.

The level sets the cost of a review more than the reading list does. Measured on one spec
pass with three reviewer personas run in parallel (`zoom_out` with a document standard,
`codebase_details`, `comprehension`), same prompt, tools, working directory and model
(`zai/glm-5.4`):

| `thinking` | LLM calls | Tokens (total / uncached) | Wall | Output that is reasoning |
| --- | --- | --- | --- | --- |
| `high` | 50 | 2.06M / 303K | 8.5 min | 88% |
| `low` | 12 | 211K / 81K | 80 s | — |

The findings differed in kind: `high` found a logic gap, `low` a compliance miss at a higher
severity. So the right level is the caller's decision, not a global default.

## How it works

- Each `/egm-*` command loads the vendored skill's `SKILL.md` (frontmatter stripped) as your
  message, so the model follows the upstream instructions directly.
- When a skill says "spawn a subagent and name a persona", the extension launches a fresh
  `pi --mode json` subprocess — genuinely zero conversation context — restricted to read-only tools,
  which reads the persona file from this package before judging.
- Reviewers are fanned out in parallel and their findings are normalized and deduplicated by the
  extension, so no reviewer ever nests another subagent.
- Skills pause at explicit human gates (single-select questions via `egm_ask`); large output goes
  to artifact files, never chat dumps.
- Long reviews persist their pipeline state as durable session entries (`egm_state`), so pause,
  resume, compaction, and branching are safe.

Port architecture and design decisions: [PLAN.md](PLAN.md). Harness guide for daily use
(delegation mapping, bootstrap details, known limits): [docs/pi.html](docs/pi.html). How the
extension works internally (diagrams, tool-by-tool): [docs/architecture.html](docs/architecture.html).

## Development

```sh
npm install                          # dependencies (vitest, typescript, oxlint, oxfmt)
npm run typecheck                    # strict tsc --noEmit over extensions/, factory/bin/ and tests/
npm run lint                         # oxlint (warnings are errors)
npm run format:check                 # oxfmt --check (npm run format rewrites)
npm test                             # unit + content-adjacent tests; integration skipped
npm run check:content                # frontmatter + relative-link integrity
EGM_E2E=1 npx vitest run tests/integration   # env-gated E2E against the real pi CLI (uses model quota)
./scripts/sync-upstream.sh           # re-vendor content from a local upstream clone + scripted adaptations
```

The recorded harness verification evidence lives in [TESTING.md](TESTING.md); upstream
provenance and the sync workflow in [UPSTREAM.md](UPSTREAM.md).

## License

Apache-2.0. This is an independent port of EGM for the Pi coding agent; it is not a Google
product and is not officially supported by Google. Vendored content inherits Apache-2.0 from
[google/elephant-goldfish-model](https://github.com/google/elephant-goldfish-model).
