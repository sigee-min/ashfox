# Contributing to Ashfox

This guide is for people changing Ashfox itself: its implementation, documentation,
translations and releases. To create assets or integrate Ashfox into a game, use
[the user documentation](../docs/README.md).

The [development manifest](../scripts/config/development-manifest.json) and its
[closed schema](../scripts/config/development-manifest.schema.json) are the versioned repository
rule authority (including `hard-cut-replacement`, `ssot-elevation-no-smuggling`,
`type-sealed-encapsulation`, and `engineering.testing.antiIllusionGates` with
`multiPartitionMinimum: 2`). Read them before changing code, then use the
[codebase map](../docs/architecture/codebase.md) for ownership and dependency boundaries.
This guide describes onboarding and commands rather than defining parallel rules.

## Product path

Ashfox assets are native `.ashfox` source files. The CLI checks, renders,
builds and exports them. Projects configure grouped inputs and deterministic
delivery through `.ashfoxworkspace` or `.ashfoxworkspace.mjs`.
The website publishes documentation, examples and read-only model previews.

Asset agents use the [Ashfox skill](../docs/skills/ashfox/SKILL.md), public guides and the
installed CLI contract. Repository contributors use this guide, the development
manifest, and the repository PR skills in `.agents/skills/` (`open-pr`, `review-pr`).
The published `docs/skills/ashfox/` skill is an asset workflow guide, not a repository bootstrap.

## Project areas

| Area                   | Responsibility                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------- |
| `apps/cli`             | Native asset commands (`init`, `doctor`, `check`, `render`, `build`, `export`) and integration tests |
| `apps/site`            | Landing, localized user guides and read-only example previews                                        |
| `packages/engine-core` | Host-independent source contracts, compiler and exports                                              |
| `packages/asset-build` | Bundle assembly, delivery and Node I/O adapters                                                      |
| `packages/audio-core`  | Deterministic audio synthesis                                                                        |
| `packages/render-core` | Headless scene rendering, capture and build replay                                                   |
| `scripts/`             | Build, release, media and quality automation                                                         |

## Setup

Use Node.js 24 or newer and install the repository dependencies:

```sh
npm ci
npm run build:cli
npm run build:public
npm run preview:public
```

Build the complete static deployment with `npm run build:public` before previewing
that bundle. Site output is generated in `apps/site/dist`; deployment output is
`dist/public`. Do not edit generated files. React and a browser authoring app are
not required for this product path.

## Verification

| Change                                               | Relevant checks                                                                         |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Source contracts and compiler                        | `npm run test:engine-core`                                                              |
| CLI and asset delivery                               | `npm run test:cli`                                                                      |
| Real PNG/GIF capture                                 | `npm run test:cli:capture`                                                              |
| Site and localized documentation                     | `npm run test:site`                                                                     |
| Landing interaction and responsive layout            | `npm --workspace @ashfox/site run test:browser`                                         |
| Downloadable documentation examples                  | `node scripts/docs/build.js && node scripts/docs/test.js` (add `--capture` for renders) |
| Skill packages and update verification               | `npm run test:skill`                                                                    |
| Audio synthesis                                      | `npm run test:audio-core`                                                               |
| Java pack delivery with built-in OGG                 | `npm --workspace @ashfox/cli run test:packs`                                            |
| Repository rules, types, complexity and architecture | `npm run quality:check`                                                                 |
| PR metadata and template check                       | `npm run quality:pr -- ...` (`node scripts/quality/prCheck.test.js`)                    |
| Code formatting                                      | `npm run format`                                                                        |
| Output determinism & glTF integrity                  | `npm run quality:products`                                                              |
| Function size and complexity ratchet                 | `node scripts/quality/complexity.js`                                                    |
| Complete release gate                                | `npm run quality`                                                                       |

Run `npm run typecheck` from the repository root to check source and test contracts.
The build derives composite TypeScript projects from imports. CLI and engine tests
share one fixture project because both suites import each other's helpers.
Generated project references, declarations, and build information stay under
`.cache/types/`. CI restores a project only when the input key matches and all
expected outputs pass their integrity check. A current main push can publish
these outputs after the static gates pass.

`quality:products` compiles every showcase domain and standard library module twice in memory to verify deterministic output without committed hash baselines. Every built GLB (including GLBs inside pack zips) must pass the Khronos glTF validator with no errors or warnings outside `KNOWN_ISSUES` in `scripts/quality/gltfGate.js`. Each entry records its exact count, so a grown or fixed known issue fails until the entry is updated.

Complexity gates limit function lines, control nesting and cognitive
complexity in the scopes declared by `quality.complexity` in the development
manifest. Existing violations are listed in `scripts/quality/complexity-baseline.json`,
which may only shrink: after reducing a function, run
`node scripts/quality/complexity.js --write` and commit the smaller baseline.

Prettier formats TypeScript and JavaScript code. Its options derive from
`engineering.style` in the development manifest; change the manifest, not the
derived `scripts/config/prettier.config.js`. Run
`git config blame.ignoreRevsFile .git-blame-ignore-revs` to skip formatting
commits in `git blame`.

## Replaying CI

Run `node scripts/quality/ciPlan.test.mjs` for discovery, revision, cache,
timeout and compiled product fixtures. To reproduce selection from the repository
root, set `ASHFOX_CI_BASE_SHA` to the base commit and run
`node scripts/quality/ciPlan.mjs`. Inspect `.cache/ci-plan/test-plan.json`
for scope, fallback reasons, assigned units and exclusions. Setting
`GITHUB_EVENT_NAME=schedule` plans the complete inventory. Compare the moved
trees with `ASHFOX_COMMIT_BASE=$(git rev-parse origin/main) node scripts/quality/manifest/inventory.js`.

The revision and module graph feed `ciPlan.mjs`. Its discovery, tier and
assignment modules replace the monolithic shard planner. Static checks,
project caches, product validation and test execution read the same
revision-bound plan. Only the current main push can publish cache entries
and merged timing samples. Quality assembles trace slices on instrumented
pull requests. Preview runs separately and retains its own trust boundary.

Register each new unit in `scripts/config/ci-tiers.json` and seed its time in
`scripts/config/ci-test-timings.json`. Each Nightly-only unit needs a standard
test exercising the same assertion. Scheduled discovery runs both tiers plus
the full product, site build and browser checks. The standard planner and timing reports use
`standardDeadline` in `scripts/quality/ciTestBudget.mjs` at three times each
tracked seed plus 60 seconds for startup. Standard file workers get 50% extra
wall time for runner contention. Capture groups retain the planned limit.
PR site and documentation contracts each have 9 seconds. The product oracle and both
cold product passes have separate budgets. Shard estimates use pooled timings, exclusive captures,
delivery work and an allowance for one cold outlier. Two minutes of each
standard job timeout cover setup, transfers and teardown. Prepare publishes
the plan and timing manifest together in the same artifact. Use observed workflow and artifact
timings for end-to-end comparisons.

## Pull request workflow

Changes to `main` land through scoped pull requests rather than direct commits:

- **Branch naming**: `<type>/<short-slug>` using a type from `workflow.commits.types`
  in the development manifest (`feat`, `fix`, `refactor`, `test`, `docs`, `chore`)
  and a lowercase kebab-case slug.
- **PR title and merge strategy**: Use Conventional Commits matching the manifest
  commit policy (`!`, plus a `BREAKING CHANGE:` footer when breaking). Default to
  **Squash and merge** so the PR title becomes the commit on `main`.
- **Template and CI check**: Fill all sections in
  [PULL_REQUEST_TEMPLATE.md](PULL_REQUEST_TEMPLATE.md) (`Summary`,
  `Scope & Impact` including `Retired authorities & tombstones`, `Verification`,
  `Review Checklist` with all required constitutional anchors). Non-draft PRs
  require checked verification and review items. CI validates this via
  `.github/workflows/ci.yml`; dry-run locally with:
  `npm run quality:pr -- --branch "$(git branch --show-current)" --title "<title>" --body-file <file>`

Engine tests with `ASHFOX_TEST_JOBS=1` load files in order, awaiting each file’s
synchronously registered `globalThis.__ashfoxEngineTestPromises` before loading
the next file. Register root completion promises during module loading and make
them own nested asynchronous work; later dynamic registrations are not supported.

Real rendering needs Chrome or Chromium; select it with `ASHFOX_CHROME_PATH`.
OGG audio encoding and showcase movies use built-in WebAssembly encoders and require no external FFmpeg.
Compilation and regular CLI checks do not require a browser UI session.

## Showcase and site builds

`docs/showcase/` owns native showcase `.ashfox` sources and `packages/library/std/` owns the standard library.
`npm run build:public` compiles all showcase assets and packs purely from source into the site output without committing binary artifacts or hash seals to Git. Ephemeral headless WebGL renders during development should write only to `/tmp` or gitignored paths.

## Documentation and releases

The [contributor guides](../docs/contributing/README.md) cover documentation publishing,
translations, release maintenance and branding. `docs/public.json` selects public
user pages; implementation documentation stays outside that catalog.

Use conventional commits according to the development manifest. Release version
changes are owned by the release PR workflow. For security issues, see [SECURITY.md](SECURITY.md).
