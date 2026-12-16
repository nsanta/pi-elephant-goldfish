#!/usr/bin/env bash
# The repo's checks. Exit 0 only when the branch is fit to review.
#
# The gate runs this script from the main checkout with the job's worktree as
# the working directory. Keep it fast, deterministic and non-interactive: no
# watch modes, no prompts, nothing that rewrites files.
#
# What this package has (package.json): unit tests, a strict TypeScript check,
# a lint pass, a format check and content checks. There is no build step: pi
# loads the TypeScript sources directly and `files` in package.json is what
# gets published.
set -euo pipefail

# A fresh worktree has no node_modules/: install exactly what package-lock.json
# pins (vitest, typescript, oxlint, oxfmt). --prefer-offline uses the npm cache
# when it can, so a machine with a warm cache passes without network.
npm ci --prefer-offline --no-audit --no-fund

# Strict TypeScript check over extensions/, factory/bin/ and tests/ (tsc --noEmit).
npm run typecheck

# Oxlint over the package with warnings treated as errors (.oxlintrc.json).
npm run lint

# Formatter check (.oxfmtrc.json); `npm run format` rewrites in place.
npm run format:check

# Unit tests: offline, deterministic, about a second. The extension modules
# import host packages (typebox, @earendil-works/pi-*) from the installed pi
# runtime; vitest.config.ts aliases them from the `pi` binary on PATH (or
# PI_PKG_DIR) and skips those suites when it finds none.
#
# tests/integration spawns the real pi CLI and spends model quota, so it is
# env-gated. `EGM_E2E=` keeps it skipped whatever the caller's environment
# holds: the gate never runs the E2E tier (TESTING.md has the commands).
EGM_E2E= npm test

# Frontmatter schema over skills/*/SKILL.md and agents/*.md, and relative-link
# integrity over the markdown under skills/, agents/, resources/, docs/ and
# README.md.
npm run check:content
