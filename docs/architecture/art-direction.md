# Art-Direction Look Adjustment Audit

Authoritative A2 inventory for epic `#3502` / issues `#3596`, `#3607` and `#3618`, measured against base commit `e2b93a3469c5` (original `#3596` measurement was against `9a350fdfc9d3e660514e32733d9e875170d95bed`; baseline reproduced from `#3503` at `23827d2af`: 1,293 files, 362 findings, 324 unexplained, 12 unresolved owner findings, 1/7 test failure, `.wgsl` omitted).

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

No path or filename exemption exists. Parenthesis-safe typed evaluation runs exclusively through exported `foldExpr`: flat product folding, parenthesis stripping, skipping unknown operands, numeric cast erasure, and untyped arithmetic after typed casts were physically removed. Known numeric types (`f64`, `f32`, `u32`, `i32`) propagate through casts, symbol references and intermediate operations via `applyBinary`; integer division truncates toward zero, `f32` rounds via `Math.fround` at each operation, and untyped JavaScript expressions retain standard `f64` arithmetic. Expressions such as `2.0 / (0.5 * 4.0)` evaluate to `1`, `(3.9 as u32) / (2.0 as u32)` evaluates to `1` (`u32`), `((16777216.0 as f32) + (1.0 as f32)) - (16777216.0 as f32)` evaluates to `0` (`f32`), and `(-7.9 as i32) / (2.0 as i32)` evaluates to `-3` (`i32`). When a numeric cast or typed operation cannot be proved under target semantics (`cast_overflow`, `integer_overflow`, `unsupported_cast`, `type_mismatch`, `invalid_unary_op`, `zero_denominator`, `non_finite`, `cycle`), `foldExpr` returns `{ value: null, type: null, refs, hops, reason }` without peeling around it or applying identity suppression, and `scanSourceLines` retains explicit unresolved evidence with path, line, reason and any reference chain. General dynamic expressions (`unknown_symbol`, `syntax`) are never classified as constants.

Generated shader blocks delimited by `// @ashfox:generated-start <module>` / `// @ashfox:generated-end <module>` are verified via `emitShaderCore` from [emit.ts](../../packages/library/sdk/shader-core/emit.ts). Emitted `sunVisibility` shaders are verified via `emitSunVisibilityShader` from [emit.ts](../../packages/library/sdk/shader-core/sunVisibility/emit.ts). Manual projections (`voxelGi/canopyFoliage.glsl` and `voxelGi/voxelGi.glsl`) are noted separately because they do not carry generator markers yet.

Cross-file binding reachability builds one declaration index (`buildShaderIndex`) used for both scanning and accounting, with line- and offset-preserving comment stripping (including nested WGSL block comments). It recognizes precision- and memory-qualified GLSL uniforms (plus `layout(...)`, `instance uniform`, Godot `: hints` / `= default`, and multi-declarators), WGSL `@group(...)` / `@binding(...)` in either order with arbitrary whitespace/comments, and fails strict mode via `uncoveredPaths` on missed declaration coverage. Liveness checks only the declaring file and its direct linked shader consumers (local `#include` edges and explicit host shader compositions); unlinked same-name shaders in the same engine never prove liveness. Findings distinguish `remove_dead` (0 self/linked reads and no uncertainty) from `verify_reachability` (dynamic/reflection markers, unexpanded host injection markers such as `// @ashfox:foliage` or `// @face-samples`, or unresolved local `#include`).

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

## Measured Inventory (`e2b93a3469c5` -> `#3618`)

| Metric | Base (`e2b93a3469c5`) | Head (`#3618`) |
| --- | ---: | ---: |
| Scanned files | 1,345 | 1,345 |
| Total findings | 366 | 366 |
| Unexplained / open findings | 329 | 329 |
| Unresolved expression findings (`foldedValue: null`) | 24 | 24 |
| Generated shader mismatches | 0 | 0 |
| Dead shader bindings (total) | 17 | 17 |
| Unconsumed wire fields | 0 | 0 |
| Verify reachability (subset of dead bindings) | 12 | 12 |
| Standard math / transfer constants (`keep_standard`) | 33 | 33 |
| Non-look homonyms (`keep_standard`) | 4 | 4 |
| Unresolved owner paths | 0 | 0 |
| Uncovered render paths | 0 | 0 |
| Strict CLI exit (`--fail-on-unexplained`) | 1 | 1 (strict nonzero until removals land) |
| Scan time (two clean runs) | 628.5 ms / 532.9 ms | 689.1 ms / 483.5 ms |
| Peak RSS (two clean runs) | 132.5 MiB / 117.8 MiB | 148.7 MiB / 133.4 MiB |
| Two-run JSON equality | Byte-identical | Byte-identical |

The only JSON diff across all 1,345 tracked files and 366 findings is `packages/library/sdk/bevy/look/src/lib.rs` `base_i`, which now preserves `aliasChain: ["night_i"]` and `evidence: "unresolved syntax expression via alias chain [night_i]"` instead of clearing `refs` on failure. Prior `#3607` (`8651fe0d123c` -> `#3607`) increased findings from 358 to 371 by surfacing 13 Godot shader bindings (1 `remove_dead`, 12 `verify_reachability`).

### Coverage by Domain

| Domain | Files |
| --- | ---: |
| `asset_build` | 30 |
| `bevy_sdk` | 29 |
| `client_readonly` | 42 |
| `compiler` | 359 |
| `dsl` | 382 |
| `exporter` | 161 |
| `generated_shader` | 63 |
| `manifest` | 64 |
| `preview` | 9 |
| `shader_core` | 24 |
| `std_recipe` | 8 |
| `texture_baker` | 41 |
| `three_sdk` | 129 |

### Findings by `#3502` Workstream and Deletion Owner

| Workstream | Owner | Issue | Findings | Scope |
| --- | --- | --- | ---: | --- |
| `contract` | `B2` | `#3597` | 10 | [artDirection.ts](../../packages/library/sdk/spec/artDirection.ts) (4 unconsumed wire keys + 6 inline defaults/coat/roughness literals) |
| `material` | `D2` | `#3600` | 126 | Surface recipes, procedural/PBR bakers, `std/material/*`, `std/asset/street/*`, read-only `docs/showcase/*` (2 findings), plus 9 acoustic roughness homonyms in `std/sound/*` |
| `transport` | `E` | `#3507` | 4 | `megaAtlas.ts:208`, `structureAtlas.ts:105`, `pcg/reduce.ts:181`, `render-core/src/diorama.ts:39` |
| `atmosphere` | `F` | `#3508` | 192 | Same scope as `#3596` (179) plus 13 newly surfaced Godot shader bindings listed below (deletion boundary with `#3445`) |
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

Note: `uAshfoxSunElevation` is declared in `worldPom.glsl:112` and read in linked consumer `atlasPom.glsl:170`. `uAshfoxRayMaxReach` is declared in `voxelDda.glsl:13` and read in linked consumers `post.glsl` and `screenLighting.glsl`.

### Newly Surfaced Godot Bindings in `#3607` (Owner `F` / `#3508`, Boundary with `#3445`; Not Removed Here)

| Shader Declaration | Uniform | Disposition | Basis |
| --- | --- | --- | --- |
| [terrain_inputs.glsl](../../packages/library/sdk/godot/adapters/v4/shaders/terrain_inputs.glsl#L16) | `macro_scales` | `remove_dead` | 0 reads in self or 5 linked shaders; 0 host refs; no injection marker |
| [ashfox_crowd_skin.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader#L9) | `u_alpha_cutoff` | `verify_reachability` | Unexpanded host injection marker (`runtime_nodes.gd` appends read at runtime) |
| [ashfox_crowd_skin.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader#L13) | `uAshfoxRainIntensity` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_crowd_skin.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader#L15) | `uAshfoxPuddleCoverage` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_crowd_skin.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader#L16) | `uAshfoxRippleTime` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_world_foliage.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader#L4) | `albedo_tex` | `verify_reachability` | Unexpanded `// @ashfox:foliage` marker (`spec/foliage.ts` injects read) |
| [ashfox_world_foliage.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader#L42) | `uAshfoxRainIntensity` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_world_foliage.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader#L44) | `uAshfoxPuddleCoverage` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_world_foliage.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader#L45) | `uAshfoxRippleTime` | `verify_reachability` | Unexpanded host injection marker; unlinked same-name refs do not prove liveness |
| [ashfox_world_scatter.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader#L32) | `actor_alpha_cutoff` | `verify_reachability` | Unexpanded host injection marker (`adapter_v4.gd` patches read at runtime) |
| [ashfox_world_scatter.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader#L33) | `actor_alpha_hash_scale` | `verify_reachability` | Unexpanded host injection marker (`adapter_v4.gd` patches read at runtime) |
| [ashfox_world_water.gdshader](../../packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader#L36) | `uAshfoxPuddleCoverage` | `verify_reachability` | 0 reads in self or linked `water_fragment.glsl`; unexpanded host injection marker |
| [light_bake.glsl](../../packages/library/sdk/godot/adapters/v4/shaders/light_bake.glsl#L18) | `point_faces` | `verify_reachability` | Unexpanded `// @face-samples` marker (`nativeTuning.ts` emits reads) |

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

Verified via [audit.test.mjs](../../scripts/art-direction/audit.test.mjs) (all 22 cases pass):

| Case | Expected | Exit |
| --- | --- | ---: |
| Inline gain (`c * 0.3`) | `artistic_inline`, `0.3`, `owner: 'D2'` | 1 |
| Renamed alias gain (`dim = 0.3; c * dim`) | `artistic_alias`, `0.3`, `aliasChain: ['dim']` | 1 |
| Multiplied composed gain (`a * b`) | `artistic_composed`, `0.3` | 1 |
| Generated shader mismatch (`aerial.core.glsl` drift) | `generated_shader`, `fix_drift` | 1 |
| GLSL plain & `highp` dead bindings (`effect.vert.glsl`) | 1 `dead_binding` (`uKeys`), exact line after comment | 1 |
| WGSL `@group @binding` & reversed `@binding @group` dead bindings | 1 `dead_binding` (`unusedGain`), `remove_dead`, exact line | 1 |
| Live shader read (`texelFetch(uKeys, ...)`) | 0 dead bindings | 0 |
| Separate same-name shaders (`a.wgsl` dead, `b.wgsl` live) | 1 `dead_binding` on `a.wgsl`, `remove_dead` | 1 |
| Linked shader consumer (`#include "a.glsl"`) | 0 dead bindings | 0 |
| Commented declarations (GLSL `//` & WGSL nested `/* /* */ */`) | 0 dead bindings | 0 |
| Ambiguous shader reachability (`// @ashfox:foliage`) | 1 `dead_binding`, `verify_reachability` | 1 |
| Unconsumed wire field (`LOOK_WIRE_NAMES.orphanGain`) | `unconsumed_wire`, `remove_dead` | 1 |
| Omitted domain path (`spec/orphan.glsl`) | Listed in `uncoveredPaths` | 1 |
| Standard transfer control (`c * 0.2126`) | `math_standard`, `keep_standard`, `owner: 'none'` | 0 |
| Non-look homonym control (`smoothstep(...radius...)`) | `non_look_homonym`, `keep_standard`, `owner: 'none'` | 0 |
| All six workstreams fixture | Exact counts in `atmosphere`, `contact`, `contract`, `material`, `transport`, `weathering` and owners `B2`/`D2`/`E`/`F`/`G`/`H` | 1 |
| Clean fixture | `totalFindings: 0`, empty `byWorkstream` | 0 |
| Rust typed identity & overflow evidence | `(3.9 as u32) / (2.0 as u32)` suppressed after folding to `1`; `(1.5 as f32) - (((16777216.0 as f32) + (1.0 as f32)) - (16777216.0 as f32))` retained at `1.5`; `(1e20 as u32) * 0.5` retained as `unresolved cast_overflow` | 1 |
| Parenthesis, typed arithmetic, `rustc` parity & cast safety (`foldExpr`) | Matches `rustc` output `[1, 0]` for `(3.9 as u32) / (2.0 as u32)` and `((16777216.0 as f32) + (1.0 as f32)) - (16777216.0 as f32)`; signed division toward zero (`-3`, `0`); referenced casts preserve `type` and `refs`; `type_mismatch`, `integer_overflow`, `cast_overflow`, `unsupported_cast` return explicit `reason` | — |
| Repo determinism & bucket consistency | Byte-identical JSON, 0 drift, 0 unresolved owners, 0 uncovered paths, 4 non-look homonyms, `scannedFileCount >= 1000`, `byWorkstream` and `unexplainedCount` match `findings` (no positive lower bounds blocking cleanup to zero) | — |

## Integration Gate for `#3508` (F)

After `#3597` (B2), `#3598` (G), `#3599` (H), `#3600` (D2), `#3507` (E) and `#3508` (F) land, rerun:

```sh
node scripts/art-direction/audit.mjs --fail-on-unexplained --format json
```

Every remaining finding must resolve to `keep_standard` with cited physical/math basis, and `deadBindingCount`, `unconsumedWireCount`, `generatedMismatchCount`, `unresolvedPaths` and `uncoveredPaths` must all be `0` before closing epic `#3502`.
