# Codebase map


Ashfox assets are authored as native `.ashfox` files. They compile independently,
including their explicit relative imports and virtual `std/...` imports backed by
`packages/library/std/*`. An optional `.ashfoxworkspace` supplies repository-wide selection,
ignore, package, build, pack, and export rules when needed; it is not required to
author or compile an asset. Generated products and receipts are rebuildable outputs.
See [Directory workspace](../guides/workspace.md).

The compiler discovers defaults through `std/core/index`. Its imports name the namespaces
used by each domain. Model and structure builds follow the camera and look imports, including
when compiling world sidecars. A workspace source at the same logical path replaces a bundled
source. Each entry collects schema-bound exports from its own dependencies. Two files in that
closure cannot export the same ID for the same schema.

Standard models and structures live under `library/std/asset/`. Import a model such as
`std/asset/notice_board` directly for a world scatter or a structure palette, including
interior mounts. A standard asset module can also import a model or structure as `item`
and declare `export design board : asset_ref { source = item; }`. Importing that module
as `board` in a world selects the corresponding record. The selected asset retains its
declared ID. Private imports do not add directory products.

The shared source header is `ashfox 1`. Five asset domains (`model`, `sprite`,
`sound`, `structure`, `vfx`) and `hooks` units share the unified block lexer/parser
in `project/program/syntax/` (with `project/world/` parsing `world` units) plus
unit suggestions, did-you-mean formatting and domain docs hints in
`project/source/suggest.ts`; the deterministic Damerau-Levenshtein and
`suggestClosest` kernels and the literal suffix-to-unit table (`SHORT_TO_DESIGN_UNIT`,
shared by the block parser and design expressions) are owned by `@ashfox/internal-contracts`. Embedded
workspace snapshots are an internal compiler projection, not a fallback when
opening a directory project's root configuration.

Both asset and block parsers highlight an unknown design type at its name.
Missing design fields point to the end of the body.
The block parser reports up to 20 independent errors per file. The world reader
normalizes its header before invoking the same bounded recovery. The lexer tracks
the next token after a discarded character so whitespace and comments cannot
turn one invalid expression into two reports. The VFX reader collects root and
entry field errors together before resolving the palette and building a recipe.

`AssetProject` is the transient host session. It binds host id/revision/time,
one validated workspace head, one explicit entry selector, the exact build
identity, and one derived `ProjectDocument`. The document remains the mature
canonical runtime/export view; it contains no source, workspace, selector, or
build identity and is never saved. This avoids forcing renderers and exporters
to interpret authoring records while keeping the workspace as the sole durable
authority.

## Repository layout

| Location                                                                            | Responsibility                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli`                                                                          | Standalone command-line product (`commands/registry.ts` closed `CLI_COMMANDS` across `init \| doctor \| check \| render \| build \| dev \| library \| docs`, thin `main.ts`, `workerEntry.ts`, `diagnostics.ts`, `observe/`, `dev/`, `packages/library/`, `docs/`, `onboarding/`); `tests/` owns CLI integration scenarios. |
| `apps/site`                                                                         | Public documentation, landing (`hero-canvas.js` ambient terrain backdrop, `landing.js`), and Asset Studio (`studio/`) read-only example previews.                                                                                                                                                                           |
| `packages/engine-core`                                                              | Host-independent source contracts, compilation, animation/VFX simulation, hooks validation, commands, and asset export.                                                                                                                                                                                                     |
| `packages/asset-build`                                                              | Bundle assembly, delivery strategy registry (`bundle/delivery/`), pack builders (`packs/`), and explicit Node I/O adapters (`node/`).                                                                                                                                                                                       |
| `packages/audio-core`, `packages/render-core`                                       | Shared true-stereo DSP audio synthesis and Three.js observation rendering.                                                                                                                                                                                                                                                  |
| `packages/internal-contracts`                                                       | Closed shared contract guards and schema version authorities.                                                                                                                                                                                                                                                               |
| `scripts/{public,skill,showcase,release,quality,docs}`                              | Repository build, publication, evidence, doctest, and verification automation.                                                                                                                                                                                                                                              |
| `packages/library/`, `docs/showcase/`, `apps/site/assets/`, `docs/`, `docs/skills/` | Embedded standard library (`packages/library/std/*`), deduplicated `docs/showcase/` workspace, published media, documentation sources, and agent skill sources.                                                                                                                                                             |

Local review applications are not release automation. Their npm commands route to
one owning workspace; the former `scripts/audio` and `scripts/items` paths have
no forwarding modules. The former flat build/showcase script paths and `examples/`
are removed. `node_modules/` is the npm development dependency cache, not authored
source or a CLI distribution payload. The released CLI is a bundled standalone CJS
file with embedded standard library (`ASHFOX_STD_LIBRARY`) and documentation
(`ASHFOX_DOCS`) payloads. Generated `dist/`, coverage, and local `.ashfox/` state
are ignored; existing user-authored local workspace state is not erased during
source reorganization.

Within `asset-build`, `bundle/` owns snapshot contracts, assembly, and the closed
`PRODUCT_DELIVERY_REGISTRY` (`bundle/delivery/{contract,model,sprite,sound,structure,vfx,registry}.ts`)
with unified GLB budget evaluation (`evaluateGlbBudget`); `packs/` owns target
dispatch and `game/`/`minecraft/` delivery; `shared/` owns deterministic hash/path
primitives; and `node/` owns filesystem, worker pool/task execution (`worldShared.ts`, `worldChunkPool.ts` SharedArrayBuffer chunk pool), Vorbis encoding, stdlib loading, configuration, and publication. Bundle, packs, and shared code
cannot import Node adapters. The public package entry remains `src/index.ts`; moved
implementation paths have no compatibility aliases.

Within the engine, `project/container/` only reads and writes portable workspace
bytes. `commands/workspace/open.ts` compiles and validates the selected entry into
a transient session; `commands/workspace/apply.ts` applies changes. Container
readers cannot import the compiler, validators, or commands. The former
`projectFile/` owner is removed rather than retained as a parallel entry point.

## Canonical build path

```text
closed workspace + exact lock + virtual stdlib + selected package entry
  -> workspace/path/package validation
  -> shared ashfox 1 lexing/parsing and nominal module resolution
  -> bounded exact design dependency evaluation and named checks
  -> immutable Typed HIR
  -> immutable instantiated asset plan
  -> rig/skeleton/socket/surface binding and deterministic motion bake
  -> concrete scene, PBR textures, colliders, expressions, and baked clips
  -> independent canonical and target validation
  -> unified export formatting (glTF/GLB, Minecraft, Godot, hook bindings)
  -> CLI capture, review evidence, and game delivery artifacts
```

Every phase is fail-closed. A diagnostic or exhausted budget discards the
candidate phase; no partial model or partially updated workspace is returned.
The compiler receives bytes and records in memory and performs no filesystem,
registry, or network access.

## Identities and atomic change

- The workspace hash is the compare-and-swap authority for a multi-file edit.
- The entry closure hash covers the selected entry and every reachable source
  and locked package byte.
- The build key also covers compiler and policy fingerprints.
- The product hash identifies the resulting concrete asset.

An edit supplies one expected workspace hash and one complete change set. The
change contains source writes/deletes and an optional full manifest, never a
caller-authored lock. After structural validation, the engine computes local
package hashes, parser-derived interface hashes, and dependency pins. Embedded
CAS records remain immutable. Strict saved-file opening still validates the
supplied lock; edit resealing is not a compatibility or repair reader.

The candidate package graph and every declared entry must compile before the
workspace head advances; every declared module must be reachable from at least
one entry. Per-file hashes may improve diagnostics but never replace workspace
authority. An unrelated entry may leave another entry's closure and product
hashes unchanged, but the new workspace head and revision invalidate every
accepted review. Review evidence is deliberately bound to the complete build
identity, not only to the selected closure.

## Source-language ownership

| Declaration        | Owns                                                                                                                                                                                  | Must not infer                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `design`           | exact typed shared values, construction datums, and named boolean checks                                                                                                              | a cyclic solution, rounded pixel, extra rig joint, or implicit placement |
| `rig contract`     | nominal joints, signed frames, allowed channels, mirror pairs, typed sockets                                                                                                          | a match from bone names or similar hierarchy                             |
| `skeleton`         | complete parent-joint-relative rest-frame implementation of one rig                                                                                                                   | missing joints, axes, scale, or root motion policy                       |
| `component`        | reusable geometry (`cube`, `plane`, `taper`, `wedge`, `cylinder`), colliders, and typed rig/socket/surface ports                                                                      | caller locals, nearby attachment, or arbitrary parent links              |
| `surface contract` | chart layout, dimensions, coverage, slots, and material ABI                                                                                                                           | a texture/chart pair from unrelated owners                               |
| `surface`          | concrete palette, grain, stamp, chart, PBR `roughness`/`metallic`, expression slots, and raster source                                                                                | hidden UV, repaint, target fork, or visual repair                        |
| `motion`           | rest-space relative rig-joint rotation/scale/translation tracks, procedural solvers (wave, gait, IK, spring, combat, layers), and expression slot tracks baked to canonical keyframes | name-based retargeting or cross-clip conflict resolution                 |
| `asset`            | concrete skeleton, component instances, surface bindings, socket connections, and motions                                                                                             | automatic assembly or optional connection                                |

Composition and nominal contracts are the reuse model. Classes, inheritance,
mixins, structural subtyping, general generics, runtime imports, mutable
registries, implicit index resolution, wildcard imports, and target-specific
source branches are not part of Ashfox.

