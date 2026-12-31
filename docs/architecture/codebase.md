# Codebase map

Ashfox assets are authored as native `.ashfox` files. They compile independently,
including their explicit relative imports and virtual `std/...` imports backed by
`packages/library/std/*`. An optional `.ashfoxworkspace` supplies repository-wide selection,
ignore, package, build, pack, and export rules when needed; it is not required to
author or compile an asset. Generated products and receipts are rebuildable outputs.
See [Directory workspace](../guides/workspace.md).

A workspace selects its providers in `libraries`. Package manifests declare exports,
dependency aliases and typed defaults. Workspace defaults disambiguate competing providers.
The graph binds imports and defaults before slicing each entry. Only content matching the
host catalog of a selected provider counts toward the library budget.

Standard models, structures and sounds live under `packages/library/std/asset/`. Import a model such as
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

| Location | Responsibility |
| --- | --- |
| [CLI](../../apps/cli/src/commands/registry.ts) | Command registration and help. The [CLI guide](../guides/cli.md) describes usage. |
| [Site](../../apps/site/src/) | Localized documentation, the [landing page](../../apps/site/src/landing.js) and [Asset Studio](../../apps/site/src/studio/) previews. |
| [Engine core](../../packages/engine-core/README.md) | Source contracts, compilation, simulation, validation and export. |
| [Asset build](../../packages/asset-build/src/) | Bundle assembly, delivery, packs and Node I/O. |
| [Audio core](../../packages/audio-core/src/) | Sound synthesis. |
| [Render core](../../packages/render-core/src/) | Three.js rendering and capture. |
| [Internal contracts](../../packages/internal-contracts/src/) | Shared contract guards and schema versions. |
| [Scripts](../../scripts/) | Build, publication and verification. [Landing scripts](../../scripts/landing/) compile [showcase sources](../showcase/) for the site. |

The CLI bundles the [standard library](../../packages/library/std/) and
[public documentation](../public.json) into a standalone CommonJS file.

In asset-build, [bundle delivery](../../packages/asset-build/src/bundle/delivery/)
selects the product builder. [Packs](../../packages/asset-build/src/packs/) assemble
game and Minecraft deliveries. Only [Node adapters](../../packages/asset-build/src/node/)
handle filesystem access, workers and publication. Bundle, packs and shared code
cannot import Node adapters.

The engine’s [workspace entrypoint](../../packages/engine-core/src/commands/workspace/open.ts)
compiles the selected entry and validates its document before returning a session.

## Canonical build path

```text
local files + package manifest + virtual stdlib + selected package entry
  -> workspace/path/package validation
  -> shared ashfox 1 lexing/parsing and nominal module resolution
  -> bounded exact design dependency evaluation and named checks
  -> immutable Typed HIR
  -> immutable instantiated asset plan
  -> rig/skeleton/socket/surface binding and deterministic motion bake
  -> concrete scene, PBR textures, colliders, expressions, and baked clips
  -> independent canonical and target validation
  -> unified export formatting (glTF/GLB, Minecraft, Three.js, Bevy 0.20.1, hook bindings)
  -> CLI capture, review evidence, and game delivery artifacts
```

Every phase is fail-closed. A diagnostic or exhausted budget discards the
candidate phase; no partial model or partially updated workspace is returned.
The compiler receives bytes and records in memory and performs no filesystem,
registry, or network access.

## Sound preview

Run `ashfox sound preview <recipe.ashfox> --variant <id> --seed <n> --out <dir>` with an
output directory outside the source tree. The command follows the selected entry’s imports
and default sound bank. The seed replaces the recipe seed before default variants are
derived. A recipe without `sfx` has no layer identities and fails at its declaration.

The preview writes four aligned PCM16 WAVs and `manifest.json`. The whoosh, transient and
body taps include voice effects, tails and ducking. Only the mix includes shared space,
mastering and the one-shot release. Target loudness uses the full variant group once.
Missing layers are silent. The manifest records the inspected mix metadata, SHA-256 hashes
of normalized inputs, tap positions and layer starts in source frames (null when absent).
Loop taps use the same cycle bounds and the dry bus crossfade weights. If a tap exceeds
PCM16 range, all stems share the recorded linear gain to preserve their relative levels.

Before loop baking or quantization the renderer compares the sum of the three taps with
the shared bus input. An absolute tolerance of 1e-10 allows Float64 addition in a different
order and roundoff through linear effects on shared accents. The production mix is checked
separately against the built WAV. The publisher retires an earlier preview of this source
before compilation, then renames a complete staged directory into place.

## Build identities and cache reuse

The model workspace hash covers canonical `{ files, manifest }`. Graph ingress orders
files by logical path, packages and entries by name, modules by subpath and dependencies
by name. All entries in the same graph share that hash. Local overrides replace bundled
standard modules before graph construction. An edit to a file or declaration changes
workspace identity even if a selected entry does not use it.

The entry closure hash covers reachable package-qualified sources, interfaces and
import edges. Its build key adds the grammar and compiler fingerprint. The product
hash identifies the compiled asset. The directory source hash also accounts for
directory configuration, including export settings.

Model deliveries reuse cached
entry artifacts across unrelated edits and bind lineage to the current workspace
hash and directory revision during bundle assembly.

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
