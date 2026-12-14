# Codebase map

This document maps ownership and dependency boundaries across Ashfox; repository rules remain in [development-manifest.json](../../scripts/config/development-manifest.json) (including `engineering.principles` rules `hard-cut-replacement`, `ssot-elevation-no-smuggling`, and `type-sealed-encapsulation`, plus `engineering.testing.antiIllusionGates` with `multiPartitionMinimum: 2`).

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

## Ownership

| Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Owner                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| workspace records, paths, locks, changes, hashes, and graph closure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `packages/engine-core/src/project/workspace/`                                            |
| virtual `std/*` library resolution and catalog descriptors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `packages/engine-core/src/project/stdlib/` (`packages/library/std/*`)                    |
| shared `ashfox 1` tokens, block parser, block-AST lowering (`blockLowering.ts`, including shared `readVec3`), and exact expression grammar                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `packages/engine-core/src/project/program/syntax/`                                       |
| unit suggestions, did-you-mean formatting and domain docs hints (fuzzy kernels: `@ashfox/internal-contracts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `packages/engine-core/src/project/source/suggest.ts`                                     |
| package-aware asset AST and parser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `packages/engine-core/src/project/program/asset/`                                        |
| nominal resolution, Typed HIR, hygiene walk (`hygieneWalk.ts`), instantiation, canonical boundaries (`canonicalSupport.ts`), texture bleed (`texture/bleed.ts`), and concrete lowering                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `packages/engine-core/src/compiler/program/asset/`                                       |
| shared scalar and 3D vector math, normalization, identity transform predicates, and the voxel corner AO kernel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `packages/engine-core/src/math/{scalar,vec3,voxelAo}.ts`                                 |
| animation curves, quaternions (`quat.ts`), wave/gait/IK/spring/combat/layer solvers, clip bake, and capability checks (`capability/`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `packages/engine-core/src/animation/`                                                    |
| concrete scene, primitives (`taper`/`wedge`/`cylinder`), colliders, expressions, export preset authority (`exportFormat.ts`), PBR textures, and the material/filter policy shared by export and preview (`materialPolicy.ts`, `textureFilter.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `packages/engine-core/src/model/`                                                        |
| texture raster, recipe composition/PNG encoding (`textureRecipe/`), unified atlas packing (`atlas/{contract,maxRects,pack}.ts`), hex RGB/OKLCH color math (`color.ts`, `oklch.ts`), the sRGB/linear color-space owner (`colorSpace.ts`) and sole linear vertex-color producer (`vertexColor.ts`), and PBR maps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `packages/engine-core/src/textures/`                                                     |
| pure VFX simulation, primitives, dissolve flipbook, audit, and Bedrock `.particle.json`/texture lowering (`bedrock.ts`) (no `export/` import)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `packages/engine-core/src/vfx/`                                                          |
| hook schemas/anchors/volumes/cues/meta/zones, modularity guard, and language bindings (`ts`/`cs`/`gd`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `packages/engine-core/src/hooks/`                                                        |
| canonical and target validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `packages/engine-core/src/validation/`                                                   |
| quality audits across models (`jointIntegrity.ts`, `exprAudit.ts`, `telemetrySum.ts`), raster stats, sprites, structures, and worlds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `packages/engine-core/src/audit/{model,raster,sprite,structure,world}/`                  |
| target compatibility and unified artifact bytes (glTF/GLB grouped under `targets/gltf/{animation,lod,material,mesh,structure,vfx,world}/`, Minecraft)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `packages/engine-core/src/export/`                                                       |
| structure evaluation (`ops/opContext.ts` + `STRUCTURE_OP_HANDLERS`), the per-layer material descriptor (`layerMaterial.ts`), the block and tile semantics catalog (`tiles/tileSemantics.ts`), and shared grid directions/queries (`gridQuery.ts`) across `{roof,trim,weather,mesh,ops,meta,tiles,interior}/` (`facingSolver.ts`, `groupings.ts`, `facingAudit.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `packages/engine-core/src/compiler/structure/`                                           |
| world parsing, 3-field spline geomorphology (`splines.ts`, `fields.ts`), soil-depth rock exposure (`soilDepth.ts`), erosion/hydrology (`hydroFlow.ts`, `hydroSort.ts`, `hydroLakes.ts`), declarative terrain-integrated settlements (`village/`: `roles.ts` owns zoning, infill and yards per structure role, `siteCheck.ts` owns building clearance, `streetPlans.ts` and `streetPlanned.ts` own street shapes, `plazaGrade.ts` owns street and plaza levels, `propCatalog.ts` owns every drawable prop and its footprint, `propSite.ts` owns prop clearance, `groundworks.ts` derives retaining walls and staircases from the finished ground, `paving.ts` owns kerb and plaza surfaces, `streetWear.ts` owns the worn surface of every medieval street and square, `kerbs.ts` raises kerbstones along them, `shell.ts` reads a building's real walls from its voxels, `wallBase.ts` sets goods and moss against those walls, `overhead.ts` hangs eave lanterns and lines between houses, `facade.ts` finds sign mounts and door steps on compiled walls, `lifeTypes.ts` is the living-village contract, `walkGrid.ts` owns villager walkability, and `life.ts` assembles smoke, sound zones, residents and animals from them), spline road grading (`roadSpline.ts`, `roadGrade.ts`), chunked meshing (`worldBuffer.ts`, `worldColumns.ts`, `worldBorder.ts`, `worldPyramid.ts`, `worldLodRing.ts`, `worldHorizon.ts`, `worldSurfaceTable.ts`, `worldRisers.ts`, `worldCanopy.ts`, `worldArchBlocks.ts`, `worldVillageProps.ts`, `worldAlleyProps.ts`), and 2D top-down QA map + vista camera framing (`worldQa.ts`, `worldQaCam.ts`; 3D perspective captures use real WebGL via `packages/render-core/src/worldRender.ts`) | `packages/engine-core/src/{project,compiler,audit}/world/`, `export/targets/gltf/world/` |
| engine runtime SDK generators (`three/`, `unity/`, `godot/`, shared `contract.ts` & `hotReload.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `packages/engine-core/src/sdk/`                                                          |
| directory template compiler pipeline (`registry` + `DOMAIN_ENTRY_COMPILERS`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `packages/engine-core/src/compiler/directory/`                                           |
| public engine-core barrel exports grouped by domain (`model`, `workspace`, `export`, `domains`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `packages/engine-core/src/index.ts`, `packages/engine-core/src/exports/`                 |
| source observation (`inspect.ts`, `operations.ts`), rendering, check, build, dev, library, docs, and onboarding CLI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `apps/cli/src/`                                                                          |

Only the asset parser interprets package-aware declarations and imports. Only
the compiler resolves nominal symbols and erases source types. Project-file,
command, CLI, renderer, and export code consume closed public records and do
not import parser or HIR internals.

Layer boundaries are enforced mechanically in `scripts/config/development-manifest.json`
under `architecture.forbiddenDependencies`:

- `vfx/` and `animation/` cannot import `export/` (pure domain/simulation cores emit
  intermediate data; `export/targets/gltf/` owns GLB serialization across Model,
  Structure, and VFX via `exporter.ts`, `structure/structureGltf.ts`, and `vfx/vfxGltf.ts`; shared `compiledModelToProjectDocument` lives in `project/create.ts`).
- `hooks/` cannot import `compiler/` or `export/`; target language emission uses
  the closed `BINDING_EMITTERS` Strategy table in `hooks/bindings/{shared,ts,cs,gd,index}.ts`.
- `compiler/` cannot import `commands/`, `validation/`, `export/`, or `sdk/` (the directory compiler produces pure `CompiledDirectoryProduct` data; `export/directory.ts` attaches runtime `emitVfxGlb` and `buildWorldGltfBundle`/`evaluateWorldAudit`).
- `model/` cannot import `compiler/` or `export/`.
- `project/` cannot import `commands/`, `compiler/`, or `validation/`.
- `render-core/` cannot import `apps/cli/src/`.

Additional permanent architecture fitness gates enforced by `scripts/quality/architecture.js` (`scripts/quality/fitness.js`):

- Zero top-level `let` declarations in `packages/engine-core/src/{compiler,export}/` (use explicit context threading or `createLazyValue` in `packages/engine-core/src/lazy.ts`).
- `<= 500` lines across all `.js/.mjs/.cjs/.ts/.tsx` files in `apps/site/{src,scripts}/` and `scripts/`.
- Zero `eslint-disable` suppression comments across `packages/`, `apps/`, and `scripts/`.

Design elaboration consumes the sealed parsed closure and substitutes exact
values before HIR. Declaration readers normalize units as rational numbers and check
bounds and integrality before rounding to binary64. The compiler reuses the parsed closure.
The asset value compiler's `signatures.ts` owns design relation names, input and
result types, contextual typing, and evaluator routing. Mirror and box alignment
use their signature inputs as context. Texel conversion infers its arguments
before checking them against the signature.
Read-only measurements in `model/measurement/` consume concrete products and
expose bounded rest-pose geometry and face UV evidence. Single-asset `check` and
`render` support `--stdin` and `--input-json` without touching disk; build verification binds delivery to its source and output receipts.

## Build replay boundary

Build replay is transient evidence derived from one validated entry build. It
starts from an empty scene, places concrete nodes in deterministic order,
applies each node's complete owning texture set atomically, activates the
selected canonical motion, and holds on the complete model. It is not source,
history, a decision log, or a second receipt.

Replay generation remains bounded and fail-closed. An oversized or stale
replay cannot mutate the workspace, product, review ledger, or artifact.

## Runtime and compatibility boundaries

Typed HIR and instantiated plans are compiler-private and erased before the
runtime product. A concrete product does not retain module, class-like, or
generic objects. A package artifact may deduplicate immutable blobs by digest,
but those blobs do not become a second authoring authority.

## Rig coordinate boundary

Skeleton binds require `parent_origin`; the origin and axes belong to the
parent joint frame. Roots use the model frame. Instantiation composes those
frames for socket placement. The IR retains `parentRestFrame` on bones and
`parentPlacement` on socket connections; there is no ambiguous rest-frame
field or duplicate connection world-frame authority.

Canonical scene pivots form an unrotated bind layout. Runtime adapters subtract
the parent pivot to recover a parent-local translation, then apply the parent's
rotation and scale once. The compiler accumulates offsets for that layout;
it must not copy a local offset directly into a canonical pivot or pre-rotate
an offset that the runtime will rotate again. Socket-owned component geometry
is shifted into this bind layout once, together with its pivots. Cubes, planes,
tapers, wedges, cylinders, and private child bones retain their local shape and
attachment.

## Verification boundary

`npm run quality:check` enforces dependency and owner boundaries, formatting, strict
types, the function complexity ratchet, and the CI Doc-Test gate (`scripts/quality/doctest.js`,
compiling every fenced `ashfox` block in `docs/` and `docs/skills/ashfox/`).
`npm run quality:products` compiles all domains (`models`, `sprites`, `vfx`, `sounds`,
`structures`, `worlds`, `packs`, `std`) twice in memory to verify deterministic output
across every domain, and validates every built GLB (packed ones included) through the
Khronos glTF validator with exceptions gated by `KNOWN_ISSUES` in
`scripts/quality/gltfGate.js` (see `.github/CONTRIBUTING.md`). Workspace tests prove
closed paths, package/lock consistency, atomic changes, closure identity, and
bounded graphs. Asset compiler tests prove nominal typing, exact frames,
surface/chart ownership, socket cardinality, deterministic instantiation,
motion bake, canonical validity, and target parity. Visual review remains an
independent rendered judgment; it never repairs source or canonical output.

## Multi-domain directory compiler

`compiler/directory/compile.ts` orchestrates workspace validation, virtual `std/*`
merging, modularity checks (`hooks/modularityGuard.ts`), and per-domain compilation
through the template pipeline and `DOMAIN_ENTRY_COMPILERS` registry in
`compiler/directory/registry.ts` across all five asset domains:

- **Model**: compiled through `compiler/program/asset/` with PBR `roughness`/`metallic`,
  `taper`/`wedge`/`cylinder` primitives, `model/collider.ts`, and `model/expression.ts`
  plus `animation/` solvers (`curves`, `quat`, `wave`, `gait`, `ik`, `spring`,
  `combat`, `layers`, `bake`, `motionExpr`).
  Model variants read damage state and break cues from parsed properties. Grouped values
  have the same meaning as bare values, and quoted punctuation stays in the cue name.
  Expression slots accept custom variant names and check them for duplicates. Invalid
  field diagnostics list only the fixed schema fields.
  A style or chart can override an inherited mask once. During binding, the compiler
  reports a second local mask at its declaration before applying inheritance.
  Unchanged styles share their parent’s frozen statements. Changed merges and inherited
  chart uses draw from the closure’s semantic tree budget before expansion. Diagnostics
  for inherited statements point to their declaring module, including nested paint values.
  Eye visibility uses the same plane corner order and UVs as Java and glTF export
  (`model/planeUv.ts`). Open cubes, cylinders and wedges sample alpha at ray hits on enabled
  exported polygons, so empty corners of the bounds remain visible.
  Eye audits share a scene bounds index across stamps and cache skull support by
  owner and orientation. Repeated faces retain their overlap weights in body lightness.
  Color matching searches distinct tones with circular hue distance. Geometry
  and expression audits share decoded texels and rectangle summaries across
  overlapping UVs on each texture. Body profiles weight fractional texel
  intersections by area and exclude stamped texels before recording tones.
  Later fills replace earlier colors, then masks replace alpha in declaration
  order. Geometry uses final crop alpha even without a mask. Expression eyes
  still require a mask. Eye and body colors include visible background texels.
  Owner bounds prune nearest and occlusion queries while preserving scene
  order on ties.
  Explicit raster recipes allow two atlas areas plus `MAX_TEXTURE_WORK` texels
  across fills and masks. The one background pass is separate.
- **Sprite**: parsed in `project/sprite/`, compiled with OKLCH hue-shifted ramps,
  parametric shapes/masks, 2D patterns, selective outlines, and bounded grain in
  `compiler/sprite/`, evaluated via pure-CPU `audit/sprite/` quality gates, and
  rendered as 512×512 4-panel `--sheet inspect` previews via `spriteInspectSheetPng`.
  Each exported tile allows one assignment per property. The parser reports a duplicate at
  the repeated assignment.
- **Sound**: parsed in `project/sound/`, synthesized through pure true-stereo DSP in
  `packages/audio-core` (`sourceFactory.ts` source registry), and checked against profile budgets (`impact | foley | creature | magic | ui | ambient`).
  Sound literals retain exact decimal values through unit conversion, integer checks and
  bounds validation. Recipe diagnostics use source declaration indexes even when validation
  sorts names. Worker recipes carry validated numeric values in source order.
  Sound design evaluation bounds each rational product by the sum of operand bit lengths
  (4,096 bits) and charges their product against 67,108,864 bit pairs per local or
  cross-module evaluation. Excess work reports `sound.design-budget` at the owning field or check.
  World ambience presets require distinct sound import aliases. The compiler reports
  the second import before resolving voices.
- **Structure**: parsed in `project/structure/`, evaluated via `StructureOpContext`
  (`ops/opContext.ts`), shared grid directions/queries (`gridQuery.ts`), and the closed `STRUCTURE_OP_HANDLERS` lookup table across
  `ops/opsVoxel.ts`, `ops/opsArch.ts`, and `ops/opsTransform.ts` with modular
  `roof/`, `trim/`, `weather/`, `mesh/`, `meta/`, `tiles/`, and `interior/` passes
  (shell, trim, contact AO, sun shafts, path/enclosure solvers, NBT/item lowering).
  Structure voxel faces store corner AO times sky visibility in vertex colour. The
  shared face encoder writes edge kinds and UV extents into the last two channels
  of `_SKY_EDGE` and `_LIGHT_ST` after atlas subdivision. The Three.js atlas path
  uses the material's `ashfoxTerrainArray.layers` records and tile rectangles for
  terrain shading and weather gradients. Authored weather rules still replace blocks.
- **VFX**: parsed in `project/vfx/`, simulated and audited in pure `vfx/` (primitives,
  voxel burst particles, dissolve flipbooks, shared OKLCH math from `textures/oklch.ts`),
  emitted as unlit glTF/GLB via `export/targets/gltf/vfx/vfxGltf.ts` and `export/targets/gltf/vfx/vfxState.ts`,
  and lowered to Bedrock `.particle.json` plus particle textures by `vfx/bedrock.ts`.
- **World**: parsed in `project/world/`, compiled in `compiler/world/` (`compile.ts`, `splines.ts`, `fields.ts`, `landformBias.ts`, `macro.ts`,
  `soilDepth.ts`, `erosion.ts`, `biome.ts`, `hydrology.ts`, `hydroFlow.ts`, `hydroLakes.ts`, `hydroSort.ts`, `astar.ts`, `roadSpline.ts`, `roadGrade.ts`, `carve.ts`, `layout.ts`, `landmark.ts`, `poi.ts`, `scatter.ts`, `encounters.ts`, `navGraph.ts`, `noise.ts`, `atmoLook.ts`, `worldState.ts`),
  audited in `audit/world/`, animated by the standalone Three.js module `packages/library/sdk/three/v185/worldLife.ts` (not yet in the generated SDK bundle), exported across `export/targets/gltf/world/` (`worldGltf.ts`, `worldChunk.ts`, `worldMesh.ts`, `worldBuffer.ts`,
  `worldColumns.ts`, `worldPyramid.ts`, `worldLodRing.ts`, `worldSurfaceTable.ts`, `worldRisers.ts`, `worldWater.ts`, `worldScatter.ts`, `worldAtlas.ts`, `worldCanopy.ts`, `worldQa.ts`,
  `worldQaCam.ts`; 3D world capture runs on real WebGL in `packages/render-core/src/worldRender.ts`), and parallelized across chunks via `asset-build` (`worldShared.ts`, `worldChunkPool.ts`).
  World surfaces resolve `side`, `opaque`, `pane_lod` and `border` against the same catalog
  of surface IDs and tile aliases. The source declarations also set `flip_v`, `hosts`,
  `horizon`, `emits_light` and `verge`. For tree and natural stamps, bind block names without the
  Minecraft namespace through `leaf_blocks` on a foliage surface with a `leaf_texture`.
  Leaf codes, LOD votes and packed rectangles follow the bound surfaces.
  With `variants = 4`, world block coordinates choose one of four deterministic recipes
  before greedy merging. Only visible choices consume packed layers. With `tiling = local`,
  a merged face spans one tile and skips triplanar projection. World tiling repeats per metre.
  Scattered structures split repeating faces at tile boundaries before the world atlas is packed.
  Ocean horizon tiles use the same resolved column wetness as the water halo.
  The extension samples each side by integer chunk index so fractional chunk
  sizes produce one ray at each corner.
  World compilation validates chamber floors and ceilings within ±512 metres before
  applying terrain edits. Feature placement consumes the original carve and portal mask.
  Foundations reserve their full block count before emission, with a per-world budget
  equal to one maximum heightfield grid.
  Roads and routes share a name registry in `project/world/parse.ts` for bridge references and navigation IDs.
  Gate cleanup trims backtracking through points and preserves coincident region anchors.
  Bridge approaches keep routed pad and tunnel heights and dry flood minima. Where those
  constraints conflict with the slope target, the affected span can steepen. A dry lip
  takes its road surface when it raises the mask and preserves stronger markings.
  Settlement entry links require a walkable anchor. Explicit ferry segments can cross open water.
  The compiler and Three.js share precipitation kinds and light fixture and enclosure types through
  `packages/library/sdk/spec/wetness.ts` and `packages/library/sdk/spec/lightFixtures.ts`.
  In `std/core/vfx/ambient`, `WeatherRules` binds `rain` and `snowstorm` to volume presets.
  Each compiled `worldState.weatherPresets` row uses `precipKind` for motion and `precipPreset`
  to select an entry in `worldState.life.ambientPresets` for appearance. Dry rows carry
  `null`. All manifest readers reject a weather row with missing or unknown `precipKind`.
  Use `none`, `rain` or `snow`. The SDKs share emitter limits, volume scaling, clock periods
  and splash budgets through `WORLD_AMBIENT_TUNING` in `packages/library/sdk/spec/ambient.ts`.
  Binding rain to `firefly` uses its tint while retaining rain streaks and splashes.
  Rebuild the world and SDK together when changing these bindings.
  Call `worldLightFixtures.register('harbor_signal', 8)` through engine-core before compiling
  a profile with `buildUrbanNightLight` and generating SDKs. Each ID has one positive finite weight.
  Pass `true` as the third registration argument to enable a Three.js halo independently
  of ranking weight. Custom fixtures default to no halo. Building hearths cast shadows
  in every settlement. Hearths, torches and emissive props flicker outside modern urban settlements.
  All SDKs receive the registered weights. Three.js also accepts registrations before loading lights.
  Three.js and Godot rank nearby fixtures by distance divided by fixture and view weights.
  Ties use distance, then X/Z bin traversal and insertion order. A position-only Godot update
  has no view bias. In-range rooms and caves enclosing the camera reserve one eighth of the
  pool (at least one slot), nearest first. The first building mount at a placement and quantized
  position wins. Only `shadow: true` requests a shadow slot. Omission and `false` opt out.
  Unity ranks point fixtures by weighted distance and budgets shadow faces per tier.
  The pool rejects unknown fixture IDs.
  It skips fixtures with invalid coordinates or nonpositive or nonfinite power. Repeated
  structure placements share local enclosure queries. Compiled fixtures take precedence
  over matching runtime mounts.
  The `.world.json` wire schema, fail-closed `readWorldManifest` validator and little-endian `decodeWorldHeightBin` live in
  `packages/library/sdk/spec/worldManifest.ts`. Engine-core re-exports them from `export/targets/gltf/world/worldManifest.ts` and `exports/worldSdk`, the Three.js SDK inlines the module, and
  the Godot and Unity generators (`sdk/{godot,unity}/worldWire.ts`) project its rule tables into `AshfoxWorldWire`. Render-core, the site build and every SDK loader validate through it.
  It re-exports `WORLD_TIME_STAGES` from `packages/library/sdk/spec/timeStages.ts` (shared by ambient masks, look anchors, the compiler life loops, preview `stage`, the CLI,
  render-core and every SDK; Godot and Unity receive it as a projected `TIME_STAGES` table that checks `worldState` stage ids) and owns `worldChunkFile`,
  the single `chunks/c_<cx>_<cz>.*` sidecar path authority shared by the exporter, render-core and the Three.js SDK.
- **Offhand IK**: `packages/library/sdk/spec/runtime.ts` owns `OFFHAND_IK_CHAINS` (weapon/free sockets, arm bones and actor-local
  pole vectors) and `OFFHAND_IK_GRIP_ANCHOR`. The Three.js SDK inlines them; `sdk/godot/tuning.ts` projects them into
  `ashfox_actor.gd` at the `@ashfox:offhand-ik` marker and `sdk/unity/tuning.ts` into `AshfoxSdkTuning`.
- **Armor slots**: `packages/engine-core/src/hooks/armor/contract.ts` owns the slot-to-joint tables; the stdlib rigs
  declare matching `armor_*` sockets and `tests/program/asset/armorslots.test.ts` asserts exact bidirectional parity.
- **Shared byte and raster utilities**: `@ashfox/internal-contracts` owns IEEE CRC-32 (`crc32`), Base64
  (`encodeBase64Bytes`) and the 5x7 inspect-sheet pixel font (`forEachPixelFontDot`) for engine-core, audio-core,
  render-core and the site build; `scripts/tests/pool.js` owns the forked test-worker pool of the CLI and engine-core runners.
- **Bundle receipt contract**: `packages/asset-build/src/bundle/receipt.ts` owns the `catalog.json`, `receipt.json`, `current.json` and output
  `owner.json` envelopes and the `ashfox-bundle:1` digest domain (`bundleHashOf`); the bundle compiler, publisher and verifier read only these constants.
- **Game asset manifest & sprite atlas wire**: the closed `assets.json` (`ashfox-game-assets`) schema and fail-closed
  `readGameAssetsManifest` live in `packages/library/sdk/spec/gameManifest.ts`; the `sprites/atlas.json` (`ashfox-sprite-atlas`)
  envelope and `readSpriteAtlas` live in `packages/library/sdk/spec/spriteAtlas.ts`. Both build on the shared rule engine
  `packages/library/sdk/spec/wire.ts` (also used by `worldManifest.ts`). Engine-core re-exports them from `sdk/gameManifest.ts`;
  the `asset-build` game-pack writer, reader and atlas packer (`packs/game/`) consume them, the Three.js SDK inlines them
  and validates before any file or texture loads, and `sdk/worldWire.ts` projects the tables into the Godot and Unity
  `AshfoxGameWire` validators.
- **World prop atlases**: Asset-build checks padded PNG dimensions before decoding, caches
  at most one page of opaque base pixels per build, and scans UV bounds once per accessor
  with one decode per eligible buffer view. Each prop's UV rewrite must fit the 64 MiB
  decoded view budget across edited views and distinct cloned transforms. The packer
  checks this before editing the prop. Shared PNG extraction hashes checked BIN ranges
  and retains one copy per output path. On overflow, MaxRects keeps the fitted prefix
  in place while trying remaining slots in key order, then attempts one compact layout
  of the selected slots. Skipped props keep their original bytes.
- **Hooks**: parsed and validated in `hooks/` (`schema`, `anchor`, `volume`, `cue`,
  `meta`, `zone`), checked workspace-wide by `modularityGuard`, and emitted into
  `.d.ts`, `.cs`, and `.gd` bindings via `hooks/bindings/`.

## CLI command dispatch & resource-pack delivery

`apps/cli/src/main.ts` dispatches main-thread invocations to `commands/registry.ts`
(`CLI_COMMANDS`: `init`, `doctor`, `check`, `render`, `build`, `dev`, `library`, `docs`)
and worker-thread executions to `workerEntry.ts` (`executeWorker` / `isPoolWorker`) or
the `asset-build` persistent worker pool.

Optional directory `packs` declarations bind named exports to item, model, structure,
VFX, and sound resources. The directory owner validates the closed configuration;
`asset-build` dispatches delivery through `PRODUCT_DELIVERY_REGISTRY`, assembles bytes
and archives, and its Node adapters own built-in WASM Vorbis encoding and publication.
See [resource-pack configuration](../guides/minecraft-packs.md). Pack-format choices are
project data; changing a version label does not change the source compiler.

The sibling `game_assets` pack emits engine-neutral GLB/PNG/audio and a closed runtime
manifest, with typed runtime hook schemas emitted via `--sdk`. See [game assets](../guides/game-assets.md).

## Shared observation renderer

`packages/render-core` owns Three scene projection, camera presets, materials,
animation sampling, capture surfaces, and deterministic build replay across models,
structures, and VFX. CLI observation consumes its public entry points. The landing
loads exported GLB with a read-only viewer. CLI bundles the headless browser entry
and drives it through a private Chrome pipe, with no network endpoint.
`apps/cli/src/observe` owns closed stdin contracts, isolated source compilation,
and binary stdout. See [the observation guide](../guides/observe.md).

### Three.js world volumetrics

The merged world post stack integrates sun scattering against CSM depth and
analytically integrates halos from the visible light pool. The reduced RGBA16F
target stores radiance and view depth. The existing grade composite uses full-resolution
depth for a joint bilateral upsample, then adds the radiance after applying GTAO.
Bloom and its first mip continue to sample the original HDR scene.

The volumetric rows below extend the [#686 tier budgets](https://github.com/sigee-hub/ashfox/issues/686).
Sizes are the allocations for a 1920 × 1080 canvas after the shared post memory
cap. Only the integration target and draw are added.

| Tier       | Total post and shadow cap |  HDR scene | Integration target | Volume bytes | Added draws |
| ---------- | ------------------------: | ---------: | -----------------: | -----------: | ----------: |
| `ultra`    |                   256 MiB | 1612 × 907 |          806 × 453 |    2,920,944 |           1 |
| `high`     |                   160 MiB | 1022 × 575 |          511 × 287 |    1,173,256 |           1 |
| `balanced` |                    96 MiB | 1562 × 878 |          390 × 219 |      683,280 |           1 |
| `mobile`   |                    48 MiB |  unchanged |                  — |            0 |           0 |

## Executable repository configuration

The Node asset-build adapter evaluates `.ashfoxworkspace.mjs` in a separate Node
process and passes its JSON result through the same closed directory reader.
Engine-core remains host-independent. Snapshot verification re-evaluates the
configuration before publication. The evaluator is trusted project code, not a
sandbox. `scripts/release/project/` owns the grouped CLI init template and sample
consumer adapter; the portable release ZIP remains the standalone asset sample.

## World water joins

Water solves connected reaches on the LOD0 column lattice before reducing interior
triangles. Streamed tiles and horizon footprints retain every boundary knot.
Virtual ocean columns use the same corner solver, including the last ring.

World water GLBs use grid-aligned quantized positions and float32 flow. Rebuild the GLBs and SDK together.
`TEXCOORD_1` stores signed glTF XZ flow, `_WATER_DEPTH` stores the depth in 1/64 m
units plus the marine fraction, and `_WATER_CASCADE` stores crest, fall and boil.
`_WATER_MOTION` stores wave scale, choppiness and clock multiplier before the
material split. Unity channels 3 and 4 and Godot CUSTOM1 and CUSTOM2 carry
(flow X, flow Z, packed depth, multiplier) and (scale, choppiness, crest, fall).
Three reads the original streams. The shared waterMotion kernel takes glTF
world metres and elapsed seconds scaled by the manifest water speed.

The water shaders apply aerial haze to the above-water color before blending
toward the underwater view. Sky reflections fade in from 25% to 35% sky access.
Shader-core owns the reflection curve, optical paths and luminance cap.

## Godot Forward+ camera and spatial ambience

Load `assets.json` with `runtime.load_manifest` before loading the world. Call
`world.configure_world_atmosphere(sun, world_environment)` once, then call
`runtime.update(delta, camera)` each frame. The world reads
`cameraSpawn.camera` on load. Each view update applies the selected field of view even without
an atmosphere. Attaching an environment later keeps that lens. If you replace
the compositor, the next update moves camera post-processing to the new stack.
Each environment gets a local stack that preserves host effect order. Other
viewports sharing the original compositor keep their own processing. Disposal
restores the original compositor if the remaining effects still match it.
Select another resolved record with
`world.set_camera(record, subject)` or `world.apply_glb_camera(bytes, subject)`.
The optional subject is a Node3D. A missing or offscreen subject uses the
authored distance. Distance and aperture must fit positive Float32.
The camera spec requires aperture ≥ 2⁻⁶⁴ to bound shader gain. A zero blur radius
disables depth of field. Positive radii must be at least 2⁻¹¹⁵ pixels at 1080p
so normalization stays finite even for a one-pixel-high view. `world.set_quality(tier)` changes the post and voice budgets.
It also rebuilds ambient visibility bins and redraws the last view without advancing time.
Lit alpha particles use depth fading on balanced, high and ultra. Mobile, additive and
unlit buckets skip depth and point shadows. Godot ambient and weather billboards follow
the world root’s uniform scale.
Dispose the world to restore the lens and release render resources and buses.

CameraPost runs after transparency and leaves the scene in linear HDR. WorldGrade
extracts and composites bloom in scene units, then applies exposure once before
neutral grading. It uses the target EV until CameraPost supplies the per-view
gain through GPU history. Native glow is disabled. CameraPost's four
RGBA16F fields use 32 bytes per reduced pixel plus 16 bytes of history per
view. Auto exposure adds eight bytes per group of 64 meter samples. Mobile skips the field passes and binds one-pixel textures. The runtime
ranks nearby layers four times per second. It routes pooled players through
enclosure filters and shared room sends. Interval shots start at their ranked
gain, while continuous layers fade in. A successful `load_manifest` discards
cached file audio and prepares each live world's layers and room impulses from
the new manifest. Loops restart on the next view update and interval shots
keep their schedule. Streams supplied by `register_audio_stream`
take precedence across reloads. A rejected manifest leaves both intact.
Godot uses AudioEffectReverb with
the registered impulse duration as a room-size input. Native audio comparison
is still required because this differs from Web Audio convolution.

### Reproduce the #1185 probe

From the repository root, run
`ASHFOX_GODOT_VIEW=/tmp/ashfox-view node packages/engine-core/run.js worldcamera --jobs 1`.
The test executes emitted GDScript math through the restricted test translator
and evaluates the embedded camera kernel. The optional output includes a
Forward+ project and the [#1183](https://github.com/sigee-min/ashfox/issues/1183)
browser audio fixture. Open `audio.html` in Chrome and save its displayed
JSON as `audio.json` alongside `project.godot`.

With Godot 4 Forward+ and audio enabled, import the generated project and
run `godot --path /tmp/ashfox-view --script res://viewprobe.gd`. Keep the
1920 × 1080 viewport. The five two-second stops match the browser trajectory.
The probe compares the last second of each stereo segment within 1.5 dB,
settled exposure within 0.25 EV of the web meter for uniform linear HDR
walls, and portrait background radius within 10% of the shared thin-lens
result. Save the printed measurements, stop PNGs and portrait PNG with
the native evidence. Native playback, captures and frame rate remain
unverified under [#1169](https://github.com/sigee-min/ashfox/issues/1169).
