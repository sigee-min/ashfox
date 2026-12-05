# Codebase map

This document maps ownership and dependency boundaries across Ashfox; repository rules remain in [development-manifest.json](../../config/development-manifest.json).

Ashfox assets are authored as native `.ashfox` files. They compile independently,
including their explicit relative imports and virtual `std/...` imports backed by
`library/std/*`. An optional `.ashfoxworkspace` supplies repository-wide selection,
ignore, package, build, pack, and export rules when needed; it is not required to
author or compile an asset. Generated products and receipts are rebuildable outputs.
See [Directory workspace](../guides/workspace.md).

The shared source header is `ashfox 1`. Five asset domains (`model`, `sprite`,
`sound`, `structure`, `vfx`) and `hooks` units share the unified block lexer/parser
in `project/program/syntax/` (with `project/world/` parsing `world` units) plus
unit suggestions, did-you-mean formatting and domain docs hints in
`project/source/suggest.ts`; the deterministic Damerau-Levenshtein and
`suggestClosest` kernels are owned by `@ashfox/internal-contracts`. Embedded
workspace snapshots are an internal compiler projection, not a fallback when
opening a directory project's root configuration.

`AssetProject` is the transient host session. It binds host id/revision/time,
one validated workspace head, one explicit entry selector, the exact build
identity, and one derived `ProjectDocument`. The document remains the mature
canonical runtime/export view; it contains no source, workspace, selector, or
build identity and is never saved. This avoids forcing renderers and exporters
to interpret authoring records while keeping the workspace as the sole durable
authority.

## Repository layout

| Location                                               | Responsibility                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/cli`                                             | Standalone command-line product (`commands/registry.ts` closed `CLI_COMMANDS` across `init \| doctor \| check \| render \| build \| dev \| library \| docs`, thin `main.ts`, `workerEntry.ts`, `diagnostics.ts`, `observe/`, `dev/`, `library/`, `docs/`, `onboarding/`); `tests/` owns CLI integration scenarios. |
| `apps/site`                                            | Public documentation, landing (`hero-canvas.js` ambient terrain backdrop, `landing.js`), and Asset Studio (`studio/`) read-only example previews.                                                                                                                                                                  |
| `packages/engine-core`                                 | Host-independent source contracts, compilation, animation/VFX simulation, hooks validation, commands, and asset export.                                                                                                                                                                                            |
| `packages/asset-build`                                 | Bundle assembly, delivery strategy registry (`bundle/delivery/`), pack builders (`packs/`), and explicit Node I/O adapters (`node/`).                                                                                                                                                                              |
| `packages/audio-core`, `packages/render-core`          | Shared true-stereo DSP audio synthesis and Three.js observation rendering.                                                                                                                                                                                                                                         |
| `packages/internal-contracts`                          | Closed shared contract guards and schema version authorities.                                                                                                                                                                                                                                                      |
| `scripts/{public,skill,showcase,release,quality,docs}` | Repository build, publication, evidence, doctest, and verification automation.                                                                                                                                                                                                                                     |
| `library/`, `showcase/`, `assets/`, `docs/`, `skills/` | Embedded standard library (`library/std/*`), deduplicated `showcase/` workspace, published media, documentation sources, and agent skill sources.                                                                                                                                                                  |
| `showcase/demo/`                                       | Playable demo game runtime embedded by the landing viewer: `platform/` engine services, `kit/` data-driven gameplay modules, `games/<id>/` content, `tests/` (`npm run test:demo`).                                                                                                                                |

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

### Demo game runtime

`showcase/demo/` holds the playable games the Asset Studio starts on top of a compiled world
(for example `thornhold_basin`). Ashfox itself has no game, simulation or cinematic
concept: the demo consumes compiled catalog products (GLB, hooks in
`gltf.extras.ashfox.hooks`, world chunks, sounds) exactly as any engine would.
Dependencies point one way: `games/<id>/` imports only `kit/index.js`, `kit/` imports
`platform/`, and `platform/` imports only third-party packages (`three`,
`@dimforge/rapier3d-compat`). The host injects what the demo does not own, such as the
site's GLB cache (`createGameSession({ loadGlb })`). `scripts/landing/viewer.js` and
`scripts/landing/build.js` consume the demo; `scripts/landing/catalog/games.js` reads
each `showcase/demo/games/<id>/meta.json`. Game assets live as ordinary `.ashfox` sources in
`showcase/` and the per-game pack workspaces `showcase/packs/<name>/`.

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

| Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Owner                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| workspace records, paths, locks, changes, hashes, and graph closure                                                                                                                                                                                                                                                                                                                                                                                                  | `packages/engine-core/src/project/workspace/`                                            |
| virtual `std/*` library resolution and catalog descriptors                                                                                                                                                                                                                                                                                                                                                                                                           | `packages/engine-core/src/project/stdlib/` (`library/std/*`)                             |
| shared `ashfox 1` tokens, block parser, block-AST lowering (`blockLowering.ts`, including shared `readVec3`), and exact expression grammar                                                                                                                                                                                                                                                                                                                           | `packages/engine-core/src/project/program/syntax/`                                       |
| unit suggestions, did-you-mean formatting and domain docs hints (fuzzy kernels: `@ashfox/internal-contracts`)                                                                                                                                                                                                                                                                                                                                                        | `packages/engine-core/src/project/source/suggest.ts`                                     |
| package-aware asset AST and parser                                                                                                                                                                                                                                                                                                                                                                                                                                   | `packages/engine-core/src/project/program/asset/`                                        |
| nominal resolution, Typed HIR, hygiene walk (`hygieneWalk.ts`), instantiation, canonical boundaries (`canonicalSupport.ts`), texture bleed (`texture/bleed.ts`), and concrete lowering                                                                                                                                                                                                                                                                               | `packages/engine-core/src/compiler/program/asset/`                                       |
| shared scalar and 3D vector math, normalization, identity transform predicates, and the voxel corner AO kernel                                                                                                                                                                                                                                                                                                                                                       | `packages/engine-core/src/math/{scalar,vec3,voxelAo}.ts`                                 |
| animation curves, quaternions (`quat.ts`), wave/gait/IK/spring/combat/layer solvers, clip bake, and capability checks (`capability/`)                                                                                                                                                                                                                                                                                                                                | `packages/engine-core/src/animation/`                                                    |
| concrete scene, primitives (`taper`/`wedge`/`cylinder`), colliders, expressions, export preset authority (`exportFormat.ts`), PBR textures, and the material/filter policy shared by export and preview (`materialPolicy.ts`, `textureFilter.ts`)                                                                                                                                                                                                                    | `packages/engine-core/src/model/`                                                        |
| texture raster, recipe composition/PNG encoding (`textureRecipe/`), unified atlas packing (`atlas/{contract,maxRects,pack}.ts`), hex RGB/OKLCH color math (`color.ts`, `oklch.ts`), the sRGB/linear color-space owner (`colorSpace.ts`) and sole linear vertex-color producer (`vertexColor.ts`), and PBR maps                                                                                                                                                       | `packages/engine-core/src/textures/`                                                     |
| pure VFX simulation, primitives, dissolve flipbook, audit, and Bedrock `.particle.json`/texture lowering (`bedrock.ts`) (no `export/` import)                                                                                                                                                                                                                                                                                                                        | `packages/engine-core/src/vfx/`                                                          |
| hook schemas/anchors/volumes/cues/meta/zones, modularity guard, and language bindings (`ts`/`cs`/`gd`)                                                                                                                                                                                                                                                                                                                                                               | `packages/engine-core/src/hooks/`                                                        |
| canonical and target validation                                                                                                                                                                                                                                                                                                                                                                                                                                      | `packages/engine-core/src/validation/`                                                   |
| quality audits across models (`jointIntegrity.ts`, `exprAudit.ts`, `telemetrySum.ts`), raster stats, sprites, structures, and worlds                                                                                                                                                                                                                                                                                                                                 | `packages/engine-core/src/audit/{model,raster,sprite,structure,world}/`                  |
| target compatibility and unified artifact bytes (glTF/GLB grouped under `targets/gltf/{animation,lod,material,mesh,structure,vfx,world}/`, Minecraft)                                                                                                                                                                                                                                                                                                                | `packages/engine-core/src/export/`                                                       |
| structure evaluation (`ops/opContext.ts` + `STRUCTURE_OP_HANDLERS`), the per-layer material descriptor (`layerMaterial.ts`), the block and tile semantics catalog (`tiles/tileSemantics.ts`), and shared grid directions/queries (`gridQuery.ts`) across `{roof,trim,weather,mesh,ops,meta,tiles,interior}/` (`facingSolver.ts`, `groupings.ts`, `facingAudit.ts`)                                                                                                                                                         | `packages/engine-core/src/compiler/structure/`                                           |
| world parsing, 3-field spline geomorphology (`splines.ts`, `fields.ts`), soil-depth rock exposure (`soilDepth.ts`), erosion/hydrology (`hydroFlow.ts`, `hydroSort.ts`, `hydroLakes.ts`), declarative terrain-integrated villages (`village/{plan,terrace,lanes,plinth,dressing,audit}.ts`), spline road grading (`roadSpline.ts`, `roadGrade.ts`), chunked meshing (`worldBuffer.ts`, `worldColumns.ts`, `worldBorder.ts`, `worldPyramid.ts`, `worldMacro.ts`, `worldLodRing.ts`, `worldHorizon.ts`, `worldSurfaceTable.ts`, `worldRisers.ts`, `worldRiserSpan.ts`, `worldCanopy.ts`, `worldPlinth.ts`, `worldVillageProps.ts`), and 2D top-down QA map + vista camera framing (`worldQa.ts`, `worldQaCam.ts`; 3D perspective captures use real WebGL via `packages/render-core/src/worldRender.ts`) | `packages/engine-core/src/{project,compiler,audit}/world/`, `export/targets/gltf/world/` |
| engine runtime SDK generators (`three/`, `unity/`, `godot/`, shared `contract.ts` & `hotReload.ts`)                                                                                                                                                                                                                                                                                                                                                                  | `packages/engine-core/src/sdk/`                                                          |
| directory template compiler pipeline (`registry` + `DOMAIN_ENTRY_COMPILERS`)                                                                                                                                                                                                                                                                                                                                                                                         | `packages/engine-core/src/compiler/directory/`                                           |
| public engine-core barrel exports grouped by domain (`model`, `workspace`, `export`, `domains`)                                                                                                                                                                                                                                                                                                                                                                      | `packages/engine-core/src/index.ts`, `packages/engine-core/src/exports/`                 |
| source observation (`inspect.ts`, `operations.ts`), rendering, check, build, dev, library, docs, and onboarding CLI                                                                                                                                                                                                                                                                                                                                                  | `apps/cli/src/`                                                                          |

Only the asset parser interprets package-aware declarations and imports. Only
the compiler resolves nominal symbols and erases source types. Project-file,
command, CLI, renderer, and export code consume closed public records and do
not import parser or HIR internals.

Layer boundaries are enforced mechanically in `config/development-manifest.json`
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
values before HIR; it does not parse again or create another durable source.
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
compiling every fenced `ashfox` block in `docs/` and `skills/ashfox/`).
`npm run quality:products` proves that compiled showcase outputs across all domains
(`models`, `sprites`, `vfx`, `sounds`, `structures`, `worlds`, `packs`, `std`) are
byte-identical to their sealed digests in `scripts/quality/products-baseline/`. Before digests
are compared or sealed, every built GLB (packed ones included) must pass the Khronos glTF
validator, with exceptions only through `KNOWN_ISSUES` in `scripts/quality/gltfGate.js` (see
`.github/CONTRIBUTING.md`). Workspace tests prove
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
- **Sprite**: parsed in `project/sprite/`, compiled with OKLCH hue-shifted ramps,
  parametric shapes/masks, 2D patterns, selective outlines, and bounded grain in
  `compiler/sprite/`, evaluated via pure-CPU `audit/sprite/` quality gates, and
  rendered as 512×512 4-panel `--sheet inspect` previews via `spriteInspectSheetPng`.
- **Sound**: parsed in `project/sound/`, synthesized through pure true-stereo DSP in
  `packages/audio-core` (`sourceFactory.ts` source registry), and checked against profile budgets (`impact | foley | creature | magic | ui | ambient`).
- **Structure**: parsed in `project/structure/`, evaluated via `StructureOpContext`
  (`ops/opContext.ts`), shared grid directions/queries (`gridQuery.ts`), and the closed `STRUCTURE_OP_HANDLERS` lookup table across
  `ops/opsVoxel.ts`, `ops/opsArch.ts`, and `ops/opsTransform.ts` with modular
  `roof/`, `trim/`, `weather/`, `mesh/`, `meta/`, `tiles/`, and `interior/` passes
  (shell, trim, contact AO, sun shafts, path/enclosure solvers, NBT/item lowering).
- **VFX**: parsed in `project/vfx/`, simulated and audited in pure `vfx/` (primitives,
  voxel burst particles, dissolve flipbooks, shared OKLCH math from `textures/oklch.ts`),
  emitted as unlit glTF/GLB via `export/targets/gltf/vfx/vfxGltf.ts` and `export/targets/gltf/vfx/vfxState.ts`,
  and lowered to Bedrock `.particle.json` plus particle textures by `vfx/bedrock.ts`.
- **World**: parsed in `project/world/`, compiled in `compiler/world/` (`compile.ts`, `splines.ts`, `fields.ts`, `landformBias.ts`, `macro.ts`,
  `soilDepth.ts`, `erosion.ts`, `biome.ts`, `hydrology.ts`, `hydroFlow.ts`, `hydroLakes.ts`, `hydroSort.ts`, `astar.ts`, `roadSpline.ts`, `roadGrade.ts`, `carve.ts`, `layout.ts`, `landmark.ts`, `poi.ts`, `scatter.ts`, `encounters.ts`, `navGraph.ts`, `noise.ts`, `atmoLook.ts`, `worldState.ts`),
  audited in `audit/world/`, exported across `export/targets/gltf/world/` (`worldGltf.ts`, `worldChunk.ts`, `worldMesh.ts`, `worldBuffer.ts`,
  `worldColumns.ts`, `worldPyramid.ts`, `worldMacro.ts`, `worldLodRing.ts`, `worldSurfaceTable.ts`, `worldRisers.ts`, `worldRiserSpan.ts`, `worldWater.ts`, `worldScatter.ts`, `worldAtlas.ts`, `worldFeatures.ts`, `worldCanopy.ts`, `worldQa.ts`,
  `worldQa.ts`, `worldQaCam.ts`; 3D world capture runs on real WebGL in `packages/render-core/src/worldRender.ts`), and parallelized across chunks via `asset-build` (`worldShared.ts`, `worldChunkPool.ts`).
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

The sibling `game_assets` pack emits engine-neutral GLB/PNG/audio, hook bindings,
and a closed runtime manifest. CLI GLB exports choose portable encoding by default,
with optimized encoding explicit in workspace exports. See [game assets](../guides/game-assets.md).

## Shared observation renderer

`packages/render-core` owns Three scene projection, camera presets, materials,
animation sampling, capture surfaces, and deterministic build replay across models,
structures, and VFX. CLI observation consumes its public entry points. The landing
loads exported GLB with a read-only viewer. CLI bundles the headless browser entry
and drives it through a private Chrome pipe, with no network endpoint.
`apps/cli/src/observe` owns closed stdin contracts, isolated source compilation,
and binary stdout. See [the observation guide](../guides/observe.md).

## Executable repository configuration

The Node asset-build adapter evaluates `.ashfoxworkspace.mjs` in a separate Node
process and passes its JSON result through the same closed directory reader.
Engine-core remains host-independent. Snapshot verification re-evaluates the
configuration before publication. The evaluator is trusted project code, not a
sandbox. `scripts/release/project/` owns the grouped CLI init template and sample
consumer adapter; the portable release ZIP remains the standalone asset sample.
