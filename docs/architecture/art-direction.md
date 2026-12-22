# Art-Direction Look Adjustment Audit

Authoritative A2 inventory for epic `#3502` / issue `#3596`, measured against base commit `9a350fdfc9d3e660514e32733d9e875170d95bed` (baseline reproduced from `#3503` at `23827d2af`: 1,293 files, 362 findings, 324 unexplained, 12 unresolved owner findings in `bevy/examples/world.rs` and `spec/artDirection.ts`, 1/7 test failure at `audit.test.mjs:87`, `.wgsl` omitted).

## Purpose and Contract

[audit.mjs](../../scripts/art-direction/audit.mjs) emits a deterministic JSON (version 2) or Markdown inventory across tracked DSL modules, standard recipes, compiler code, texture/PBR bakers, glTF exporters, asset-build game/preview paths, manifest defaults, shader-core sources and emitters, generated engine shaders, Three.js SDK, Render Core, Bevy Rust/WGSL SDK, showcase sources and read-only external client files (`apps/site/src/`, `scripts/landing/viewer/`, `scripts/docs/web-game/`).

Each finding records:

- `path`, `line`, `symbol`, `category`, `domain`, `workstream`, `stage`, `producer`
- `expression`, `foldedValue`, `aliasChain`
- `inputUnit`, `outputUnit`, `colorSpace`
- `provenance` (`math_standard`, `non_look_homonym`, `artistic_inline`, `artistic_alias`, `artistic_composed`, `authored_default`, `stage_override`, `generated_shader`, `dead_binding`, `unconsumed_wire`)
- `consumers` (downstream relative importers or host uniform setters)
- `disposition` (`keep_standard`, `remove_or_justify`, `fix_drift`, `remove_dead`, `verify_reachability`)
- `owner` (`A2`, `B2`, `D2`, `E`, `F`, `G`, `H`, `client_readonly`, `none`, or `unresolved`) and `ownerIssue`
- `evidence` (evaluation, reachability, indirection, or drift basis)

No path or filename exemption exists. Parenthesis-safe evaluation runs exclusively through exported `foldExpr`: flat product folding, parenthesis stripping, and skipping unknown operands were physically removed. Expressions such as `2.0 / (0.5 * 4.0)` evaluate to `1`; unknown symbols and zero denominators return `null` without fabricating values.

Generated shader blocks delimited by `// @ashfox:generated-start <module>` / `// @ashfox:generated-end <module>` are verified via `emitShaderCore` from [emit.ts](../../packages/library/sdk/shader-core/emit.ts). Emitted `sunVisibility` shaders are verified via `emitSunVisibilityShader` from [emit.ts](../../packages/library/sdk/shader-core/sunVisibility/emit.ts). Manual projections (`voxelGi/canopyFoliage.glsl` and `voxelGi/voxelGi.glsl`) are noted separately because they do not carry generator markers yet.

Cross-file binding reachability scans GLSL, GDShader, HLSL and WGSL declarations against all shaders in the same SDK engine directory plus host code. Numeric matching alone is never treated as dead-code proof; findings distinguish `remove_dead` (0 shader reads, no dynamic/reflection marker) from `verify_reachability` (dynamic/reflection indirection present).

PR `#3501` (`feat(interior): build multi-level trusses and lit mounts for harbor rooms`) is already merged (`2026-12-21`), and `interior/mesh.ts` no longer contains inline `0.72` / `0.44` / `0.14` warm weights. The obsolete `BLOCKING_PR_RULES` table was physically deleted.

## Running the Audit

```sh
# Deterministic JSON inventory (no timestamps or memory fields in payload)
node scripts/art-direction/audit.mjs --format json

# Print scan time and RSS to stderr without affecting JSON determinism
node scripts/art-direction/audit.mjs --format json --stats

# Human-readable summary
node scripts/art-direction/audit.mjs --format markdown

# Strict gate: exits 1 on any unexplained, drifted, dead, unconsumed, unresolved or uncovered path
node scripts/art-direction/audit.mjs --fail-on-unexplained

# Focused verification suite (independent fixtures + arithmetic + repo determinism)
node --test scripts/art-direction/audit.test.mjs
```

## Measured Inventory (`9a350fdfc9d3e660514e32733d9e875170d95bed`)

| Metric | Baseline (`#3503`) | A2 (`#3596`) |
| --- | ---: | ---: |
| Scanned files | 1,293 | 1,336 |
| Total findings | 362 | 358 |
| Unexplained / open findings | 324 | 321 |
| Generated shader mismatches | 0 | 0 |
| Dead shader bindings | — | 4 |
| Unconsumed wire fields | — | 4 |
| Verify reachability | — | 0 |
| Standard math / transfer constants (`keep_standard`) | 34 | 33 |
| Non-look homonyms (`keep_standard`) | 4 | 4 |
| Unresolved owner paths | 2 (12 findings) | 0 |
| Uncovered render paths | — | 0 |
| Strict CLI exit (`--fail-on-unexplained`) | 1 | 1 (strict nonzero until removals land) |
| Scan time (two clean runs) | — | 442.8 ms / 445.0 ms |
| Peak RSS (two clean runs) | — | 107.4 MiB / 120.7 MiB |
| Two-run JSON equality | — | Byte-identical |

The drop from 362 to 358 reflects removing 5 false-positive array-index expressions (`[i * 3 + 2] => 3 + 2 = 5`) and cross-parenthesis flattenings (`255 * 0.35 = 89.25`, `0.25 * 1 = 0.25`) while adding 4 real dead GLSL uniforms and 4 real unconsumed `artDirection.ts` wire keys.

### Coverage by Domain

| Domain | Files |
| --- | ---: |
| `asset_build` | 29 |
| `bevy_sdk` | 27 |
| `client_readonly` | 42 |
| `compiler` | 359 |
| `dsl` | 382 |
| `exporter` | 161 |
| `generated_shader` | 63 |
| `manifest` | 63 |
| `preview` | 9 |
| `shader_core` | 24 |
| `std_recipe` | 8 |
| `texture_baker` | 41 |
| `three_sdk` | 128 |

### Findings by `#3502` Workstream and Deletion Owner

| Workstream | Owner | Issue | Findings | Scope |
| --- | --- | --- | ---: | --- |
| `contract` | `B2` | `#3597` | 10 | [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts) (4 unconsumed wire keys + 6 inline defaults/coat/roughness literals) |
| `material` | `D2` | `#3600` | 126 | Surface recipes, procedural/PBR bakers, `std/material/*`, `std/asset/street/*`, read-only `docs/showcase/*` (2 findings), plus 9 acoustic roughness homonyms in `std/sound/*` |
| `transport` | `E` | `#3507` | 4 | `megaAtlas.ts:208`, `structureAtlas.ts:105`, `pcg/reduce.ts:181`, `render-core/src/diorama.ts:39` |
| `atmosphere` | `F` | `#3508` | 179 | `presets.ashfox` (50), `bevy/look/src/lib.rs` (20), `bevy/examples/world.rs` (6), `bevy/look/tests/bindings.rs` (2), `atmoLook.ts` (6), `worldAtmoMath.ts` (6), `pcg/sidecars.ts` (1), `shader-core/*` (9), `three` shaders/core (22), `godot`/`unity` shaders (46, deletion boundary with `#3445`), `voxelGi/*` (4), `rasterMaterial.ts` (2), `worldCanopy.ts` (1), `worldWindowLod.ts` (1), `spec/water.ts` (1) |
| `contact` | `G` | `#3598` | 1 | `worldSubVoxel.ts:61` (`exposure` factor `0.35`) |
| `weathering` | `H` | `#3599` | 1 | `pcg/weathering.ts:142` (`exposure` factor `0.9`) |
| `client_readonly` | `client_readonly` | `#3572` | 0 | `apps/site/src/`, `scripts/landing/viewer/`, `scripts/docs/web-game/` audited read-only |
| `none` | `none` | — | 37 | 33 `math_standard` + 4 `non_look_homonym` |
| `unresolved` | `unresolved` | — | 0 | None |

Note: Godot (`.gd` / `.gdshader`) and Unity (`.cs` / `.shader` / `.hlsl`) deletion stays with `#3445`; `#3502` claims no duplicate deletion credit. The 9 acoustic `roughness` assignments under `packages/library/std/sound/` are vocal/synthesis roughness (not PBR surface roughness), recorded honestly without a path exemption.

## Dead Bindings and Unconsumed Wire Fields

### Dead Shader Uniforms (`provenance: "dead_binding"`, `disposition: "remove_dead"`, owner `F` / `#3508`)

All 4 uniforms have 0 reads across all 31 Three.js shader files and no dynamic/reflection indirection:

| Shader Declaration | Uniform | Host Setter (only consumer) |
| --- | --- | --- |
| [coneTrace.glsl](../../packages/library/sdk/three/adapters/v185/shaders/voxelGi/coneTrace.glsl#L206) | `uAtlasSize` | [coneTrace.ts](../../packages/library/sdk/three/core/voxelGi/coneTrace.ts) |
| [coneTrace.glsl](../../packages/library/sdk/three/adapters/v185/shaders/voxelGi/coneTrace.glsl#L211) | `uMaxBricks` | [coneTrace.ts](../../packages/library/sdk/three/core/voxelGi/coneTrace.ts) |
| [worldAerial.glsl](../../packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl#L559) | `uAshfoxLampHazeCoolTint` | [lampHaze.ts](../../packages/library/sdk/three/core/lampHaze.ts) |
| [worldSky.frag.glsl](../../packages/library/sdk/three/adapters/v185/shaders/worldSky.frag.glsl#L12) | `uCloudLayers` | [worldAtmo.ts](../../packages/library/sdk/three/core/worldAtmo.ts) |

Note: `uAshfoxSunElevation` is declared in `worldPom.glsl:112` and read in `atlasPom.glsl:170` (cross-file shader read).

### Unconsumed Wire Fields (`provenance: "unconsumed_wire"`, `disposition: "remove_dead"`, owner `B2` / `#3597`)

All 4 keys in `ART_DIRECTION_WIRE_NAMES` have 0 references outside `artDirection.ts` across 2,020 non-test files (only `ART_DIRECTION_BOUNDS` is imported by `packages/library/sdk/spec/surface.ts`):

| Location | Wire Key |
| --- | --- |
| [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts#L78) | `luminanceTolerance` |
| [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts#L79) | `luminanceBands` |
| [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts#L80) | `areaMasks` |
| [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts#L81) | `mipSemantics` |

## Reconciled Previously-Unresolved Paths (12 Findings -> 0 Unresolved)

| Path | Findings | Owner | Workstream | Issue |
| --- | ---: | --- | --- | --- |
| [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts) | 10 (6 literals + 4 unconsumed wire keys) | `B2` | `contract` | `#3597` |
| [world.rs](../../packages/library/sdk/bevy/examples/world.rs) | 6 (`fog`, `contrast`, `bloom` ×2, `exposure`, `emission`) | `F` | `atmosphere` | `#3508` |

## Key Open Adjustments by Owner (Still Present, Zero Calibration Edits in `#3596`)

- **`B2` (`#3597`)**: `artDirection.ts` (`coat` 0.6/0.65/0.7/0.8, roughness 0.3, 4 unconsumed wire keys).
- **`D2` (`#3600`)**: `std/structure/surface/fixtures.ashfox` (27), `textures/surface/materials/masonry.ts` (9), `std/core/material/finish.ashfox` (9), `std/asset/street/bus_shelter.ashfox` (7), `std/core/material/metal.ashfox` (5), `std/world/surface/terrain.ashfox` (5), `textures/surface/materials/rock.ts` (4), `grass.ts` (3), `wood.ts` (2), `architectural.ts` (2), `texturePbr.ts` (2), `leafCluster.ts` (1), `surfaceField.ts` (1), read-only `docs/showcase/*` (2: `port_sailor.ashfox`, `theme.ashfox`).
- **`E` (`#3507`)**: `megaAtlas.ts:208` (`0.88`), `structureAtlas.ts:105` (`0.88`), `diorama.ts:39` (`0.88`), `pcg/reduce.ts:181` (`0.78`).
- **`F` (`#3508`)**: `std/core/look/presets.ashfox` (50), `bevy/look/src/lib.rs` (20, incl. `NIGHT_FILL_RATIO * NIGHT_MOON_KEY_BOOST = 0.3024`, `EMISSIVE_GOLDEN_HOUR_GAIN = 0.55`, `EMISSIVE_DAWN_GAIN = 0.25`), `bevy/examples/world.rs` (6), `bevy/look/tests/bindings.rs` (2), `atmoLook.ts` (6), `worldAtmoMath.ts` (6), `lpvSolver.ts:267-269` (`0.1625` composed bounce), `worldSky.frag.glsl` (6), `worldAerial.glsl` (2), `worldWater.frag.glsl` (2), `post/config.ts` (3), `rasterMaterial.ts` (2), `worldCanopy.ts:37`, `worldWindowLod.ts:80`, `pcg/sidecars.ts:182`, plus 4 dead GLSL uniforms listed above.
- **`G` (`#3598`)**: `worldSubVoxel.ts:61` (`exposure` factor `0.35`).
- **`H` (`#3599`)**: `pcg/weathering.ts:142` (`exposure` factor `0.9`).

### Non-Look Homonyms (4 Findings, Semantic Data Rule -> `keep_standard`)

| Path | Line | Symbol | Actual Meaning & Rule |
| --- | ---: | --- | --- |
| `packages/engine-core/src/compiler/structure/interior/shellFloor.ts` | 63 | `seam` | Integer plank grid offset (`\bseam\s*=\s*[^;]*%`) |
| `packages/engine-core/src/compiler/world/pcg/macro.ts` | 137 | `ramp` | Spatial terrain heightfield `smoothstep` ramp (`\bsmoothstep\s*\([^)]*radius`) |
| `packages/engine-core/src/compiler/world/pcg/routes.ts` | 402 | `drainageFlow` | Road slope (`grade`) driving drainage flow (`\bdrainage\w*|\bflowFlux\b`) |
| `packages/engine-core/src/export/targets/gltf/world/worldSubCuts.ts` | 35 | `relief` | Vault height perturbation amplitude (`\bMath\.sin\s*\([^)]*\)\s*\*\s*Math\.cos\s*\([^)]*\)\s*\*\s*roughness\b`) |

## Verification & Negative Controls

Verified via [audit.test.mjs](../../scripts/art-direction/audit.test.mjs) (all 11 cases pass; stale production-literal and merged-PR `#3501` assertions deleted):

| Case | Expected | Exit |
| --- | --- | ---: |
| Inline gain (`c * 0.3`) | `artistic_inline`, `0.3`, `owner: 'D2'` | 1 |
| Renamed alias gain (`dim = 0.3; c * dim`) | `artistic_alias`, `0.3`, `aliasChain: ['dim']` | 1 |
| Multiplied composed gain (`a * b`) | `artistic_composed`, `0.3` | 1 |
| Generated shader mismatch (`aerial.core.glsl` drift) | `generated_shader`, `fix_drift` | 1 |
| WGSL dead binding (`@group(0) @binding(0) var<uniform> unusedGain`) | `dead_binding`, `remove_dead` | 1 |
| Unconsumed wire field (`LOOK_WIRE_NAMES.orphanGain`) | `unconsumed_wire`, `remove_dead` | 1 |
| Omitted domain path (`spec/orphan.glsl`) | Listed in `uncoveredPaths` | 1 |
| Standard transfer control (`c * 0.2126`) | `math_standard`, `keep_standard`, `owner: 'none'` | 0 |
| Non-look homonym control (`smoothstep(...radius...)`) | `non_look_homonym`, `keep_standard`, `owner: 'none'` | 0 |
| Parenthesis & zero/unknown denominator checks (`foldExpr`) | `2.0 / (0.5 * 4.0) === 1`; unknown and zero denominators return `null` | — |
| Repo determinism & workstream coverage | Byte-identical JSON, 0 drift, 0 unresolved, 0 uncovered, 4 non-look homonyms, all 6 active workstreams populated, `unexplainedCount > 0` | — |

## Integration Gate for `#3508` (F)

After `#3597` (B2), `#3598` (G), `#3599` (H), `#3600` (D2), `#3507` (E) and `#3508` (F) land, rerun:

```sh
node scripts/art-direction/audit.mjs --fail-on-unexplained --format json
```

Every remaining finding must resolve to `keep_standard` with cited physical/math basis, and `deadBindingCount`, `unconsumedWireCount`, `generatedMismatchCount`, `unresolvedPaths` and `uncoveredPaths` must all be `0` before closing epic `#3502`.
