---
name: review-pr
description: >-
  Audits a pull request or branch diff in the Ashfox repository against the
  development manifest, architecture boundaries, output invariance, and PR
  checklist. Use when reviewing a PR, inspecting branch changes, or checking
  squash-merge readiness.
---

# Review PR

Structured review runbook for Ashfox repository changes.

## Steps

1. **Gather context and authority**:
   - Inspect the PR metadata and diff (`gh pr view`, `gh pr diff`, or
     `git diff main...HEAD`).
   - Read [development-manifest.json](../../../scripts/config/development-manifest.json) and
     [codebase.md](../../../docs/architecture/codebase.md) for the touched areas.

2. **Check PR hygiene**:
   - Confirm branch name (`<type>/<short-slug>`), Conventional Commits title,
     and populated sections/checklists from
     [.github/PULL_REQUEST_TEMPLATE.md](../../../.github/PULL_REQUEST_TEMPLATE.md),
     including a non-empty `- **Retired authorities & tombstones**:` entry and
     all required constitutional anchors in `## Review Checklist`.
   - Verify the PR covers one atomic slice with no generated artifacts
     (`dist/`, local `.ashfox/`), unrelated edits, or secrets.

3. **Audit Ashfox invariants**:
   - **Single authority & closed contracts**: no parallel write paths,
     compatibility shims, or legacy re-exports; persisted/transport readers
     reject unknown keys; public contract changes add versioned contract tests.
   - **Hard-cut replacement**: superseded types, optional fallback fields, mode
     flags, and old entrypoints are physically deleted in the same PR with all
     secondary consumers (LOD, horizon, lighting/AO, colliders, navigation,
     caches, CLI, SDKs, docs) migrated atomically and retired paths tombstoned.
   - **SSOT elevation, no magic-key smuggling, & no full-scan**: shared
     capabilities and schemas live in canonical SSOT owners; reject domain-local
     duplicate parsers/helpers, magic strings / node-name suffix regexes /
     ad-hoc `userData` keys, and avoidable linear full-tree or full-collection
     scans.
   - **Type sealing & anti-illusion verification (`K >= 2`)**: invalid states
     and raw-mutation bypasses are unrepresentable at compile time via closed
     non-optional contracts and minimal public package barrels; tests verify
     beyond `K = 1` toy fixtures (`K >= 2` partitions, boundary/rotation
     coverage, cold-cache / worker / binary GLB roundtrips, and leak-free
     disposal within production budgets).
   - **Pure core vs I/O adapters**: `packages/engine-core` performs no
     filesystem, network, or host imports; Node I/O stays in
     `packages/asset-build/src/node/` and `apps/cli`.
   - **Clean code, Clean Architecture & SRP (within touched scope)**:
     verify single responsibility per module/function, strict layer boundaries,
     clear naming, and zero duplicated logic or god-files; flag and fix
     architectural leaks before approval.
   - **Compile speed & compiled-output efficiency (within touched scope)**:
     inspect and fix avoidable `O(N^2)` passes, redundant rasterization or
     re-encoding, and unnecessary allocations in hot paths, plus compiled
     output footprints (draw calls, material/sampler deduplication,
     vertex/triangle & collider budgets, texture/audio/VRAM footprint, and zero
     runtime leaks).
   - **Fail-closed stateful paths**: `success`, `cancellation`,
     `stale-revision`, `invalid-input`, and `exception` leave no partial state.
   - **Output invariance**: if `scripts/quality/products-baseline.json`
     changed, verify the PR intends that change, explains it in
     `## Scope & Impact`, and adds regression coverage.
   - **Complexity & format hygiene**: `scripts/quality/complexity-baseline.json`
     stays `{}` and `scripts/config/.prettierignore` gains no source exemptions.
   - **Docs & localization**: user-visible behavior or CLI changes update docs
     and translations together.

4. **Verify locally (when checked out)**:

   ```sh
   npm run quality:check
   npm run quality:products
   ```

   Run affected workspace test suites (or `npm run quality` for release-ready PRs)
   and confirm `prCheck.js` passes for the PR metadata.

5. **Report findings**:
   - Group output into **Blocking**, **Non-blocking**, and **Questions** with
     `file:line` references.
   - State observed verification results and a clear **Squash-merge readiness**
     verdict (`Ready` / `Changes requested`).
