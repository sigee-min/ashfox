# Art-Direction Look Adjustment Audit

Authoritative baseline report for epic `#3502` / issue `#3503` measured at commit `862d7fe8d`.

## Purpose and Contract

[audit.mjs](../../scripts/art-direction/audit.mjs) emits a deterministic JSON or Markdown inventory of look adjustments across tracked DSL modules, standard recipes, compiler code, texture/PBR bakers, glTF exporters, asset-build game/preview paths, manifest defaults, shader-core sources, generated engine shaders, Three.js SDK, Render Core and Bevy Rust SDK.

Each finding records:

- `path`, `line`, `symbol`, `category`, `domain`
- `expression`, `foldedValue`, `aliasChain`
- `inputUnit`, `outputUnit`, `colorSpace`
- `provenance` (`math_standard`, `artistic_inline`, `artistic_alias`, `artistic_composed`, `authored_default`, `stage_override`, `generated_shader`)
- `consumers` (downstream relative importers)
- `disposition` (`keep_standard`, `remove_or_justify`, `fix_drift`)
- `owner` (`D`, `E`, `F`, `none`, or `unresolved`)

No permanent grandfather list exists. Standard mathematical and transfer coefficients (IEC 61966-2-1 sRGB transfer, ITU-R BT.709 luminance weights, dielectric F0 / water Fresnel, Rayleigh/Mie phase constants, `pi`, 8-bit channel scale) are separated from artistic choices via `provenance: "math_standard"` and `disposition: "keep_standard"`.

Generated shader blocks delimited by `// @ashfox:generated-start <module>` and `// @ashfox:generated-end <module>` are verified directly against `emitShaderCore` from [emit.ts](../../packages/library/sdk/shader-core/emit.ts). Any drifted or missing source block is reported with `disposition: "fix_drift"`.

## Running the Audit

```sh
# Deterministic JSON inventory
node scripts/art-direction/audit.mjs --format json

# Human-readable summary
node scripts/art-direction/audit.mjs --format markdown

# Strict gate for issue #3508 (F): exits 1 on any unexplained or drifted finding
node scripts/art-direction/audit.mjs --fail-on-unexplained

# Focused verification suite (includes negative controls)
node --test scripts/art-direction/audit.test.mjs
```

## Baseline Coverage (`862d7fe8d`)

| Metric | Value |
| --- | ---: |
| Scanned files | 1,265 |
| Total findings | 483 |
| Unexplained artistic / default / stage adjustments | 449 |
| Generated shader mismatches | 0 |
| Standard math / transfer constants (control) | 34 |
| Unresolved owner paths | 14 |

### Coverage by Domain

| Domain | Files |
| --- | ---: |
| `asset_build` | 29 |
| `bevy_sdk` | 11 |
| `compiler` | 355 |
| `dsl` | 382 |
| `exporter` | 156 |
| `generated_shader` | 63 |
| `manifest` | 62 |
| `preview` | 9 |
| `shader_core` | 22 |
| `std_recipe` | 8 |
| `texture_baker` | 40 |
| `three_sdk` | 128 |

### Findings by Owner

| Owner | Issue | Count |
| --- | --- | ---: |
| D | `#3506` | 312 |
| E | `#3507` | 4 |
| F | `#3508` | 113 |
| `none` (standard math/transfer) | — | 34 |
| `unresolved` | Reconcile below | 20 |

### Findings by Provenance

| Provenance | Count |
| --- | ---: |
| `artistic_alias` | 2 |
| `artistic_composed` | 14 |
| `artistic_inline` | 405 |
| `authored_default` | 5 |
| `math_standard` | 34 |
| `stage_override` | 23 |

### Findings by Category

| Category | Count |
| --- | ---: |
| `albedo` | 38 |
| `ao` | 49 |
| `bloom` | 26 |
| `bounce` | 28 |
| `coat` | 9 |
| `contrast` | 153 |
| `emission` | 18 |
| `exposure` | 6 |
| `fog` | 31 |
| `saturation` | 31 |
| `smoothness` | 63 |
| `tint` | 6 |
| `tone_response` | 6 |
| `transfer_gamma` | 19 |

## Key Measured Findings

- [wood.ts](../../packages/engine-core/src/textures/surface/materials/wood.ts#L254-L257): inline seam RGB multipliers `sr`/`sg`/`sb` = `0.3` (`albedo`, owner `D`), `ironHalo` = `0.28` (`tint`, owner `D`), 1 consumer (`materials/index.ts`).
- [masonry.ts](../../packages/engine-core/src/textures/surface/materials/masonry.ts#L131-L132): inline roughness terms `mortarR` = `0.02`, `stoneR` = `0.2` (`smoothness`, owner `D`).
- [textures.ashfox](../../packages/library/std/world/surface/textures.ashfox#L12-L60): authored `contrast` values `1.32`–`2.1` across terrain/road recipes (owner `D`).
- [textures.ashfox](../../packages/library/std/structure/surface/textures.ashfox#L185): `arch_deadwood_bark_texture.contrast = 2.7` (owner `D`).
- [lib.rs](../../packages/library/sdk/bevy/look/src/lib.rs#L925-L946): stage overrides `NIGHT_FILL_RATIO * NIGHT_MOON_KEY_BOOST` folded to `0.3024` (`bounce`, owner `F`), `LookStage::GoldenHour => EMISSIVE_GOLDEN_HOUR_GAIN` folded to `0.55`, `LookStage::Dawn => EMISSIVE_DAWN_GAIN` folded to `0.25` (`emission`, owner `F`).
- [worldAerial.glsl](../../packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl#L448): subterranean mix factor `0.85` (`ao`, owner `F`). Note: generated block currently matches [aerial.core.glsl](../../packages/library/sdk/shader-core/aerial.core.glsl) (`generatedMismatchCount = 0`).
- [post.core.glsl](../../packages/library/sdk/shader-core/post.core.glsl#L151): `ashfoxPostLuma` Rec.709 luminance control entries (`math_standard`, `keep_standard`, owner `none`).

## Unresolved Path Reconciliation

Collision check performed against open PRs on `sigee-min/ashfox` (`#2428`, `#2744`, `#3458`, `#3461`, `#3462`, `#3464`, `#3482`, `#3489`, `#3498`, `#3501`).

### Real Look Owners Missing from D/E/F Exclusive Write Lists

| Path | Line | Signal | Proposed Owner | Open PR Collision |
| --- | ---: | --- | --- | --- |
| `packages/engine-core/src/compiler/program/asset/texturePbr.ts` | 22 | `roughness: 0.88` default | D (`#3506`) | None |
| `packages/engine-core/src/compiler/sprite/rasterMaterial.ts` | 598 | `s.contrast * 1.4` | D (`#3506`) | None |
| `packages/engine-core/src/compiler/structure/interior/mesh.ts` | 340 | `clamp01((ao + w * 0.72) * tr)` | D/F (`#3506`/`#3508`) | PR `#3501` |
| `packages/engine-core/src/export/targets/gltf/structure/structureAtlas.ts` | 105 | `roughness ?? 0.88` (4 consumers) | D/E (`#3506`/`#3507`) | None |
| `packages/engine-core/src/export/targets/gltf/world/worldCanopy.ts` | 37 | `tint = 0.86 + mistAlpha * 0.14` | F (`#3508`) | None |
| `packages/engine-core/src/export/targets/gltf/world/worldSubVoxel.ts` | 61 | `0.65 + (v / 255) * 0.35` exposure | F (`#3508`) | None |
| `packages/engine-core/src/export/targets/gltf/world/worldWindowLod.ts` | 80 | `emissive[i] * 0.85` | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/index.ts` | 51 | `lantern: 0.15` emission | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/lpvSolver.ts` | 267 | `LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT` (`0.1625`) | F (`#3508`) | None |
| `packages/render-core/src/diorama.ts` | 39 | `surface.roughness[i] ?? 0.88` | E (`#3507`) | None |

### Non-Look Homonym Hits (Do Not Edit or Exempt Permanently)

| Path | Line | Actual Meaning |
| --- | ---: | --- |
| `packages/engine-core/src/compiler/structure/interior/shellFloor.ts` | 63 | Voxel tile coordinate offset (`seam`) |
| `packages/engine-core/src/compiler/world/pcg/macro.ts` | 137 | Terrain shape `smoothstep` ramp |
| `packages/engine-core/src/compiler/world/pcg/routes.ts` | 402 | Road slope (`grade`) |
| `packages/engine-core/src/export/targets/gltf/world/worldSubCuts.ts` | 35 | Geometric height perturbation (`roughness`) |

## Verification & Negative Controls

Verified via [audit.test.mjs](../../scripts/art-direction/audit.test.mjs) (all 6 cases pass):

| Case | Reproducible Input | Expected | Observed |
| --- | --- | --- | --- |
| Inline gain | `const albedo = c * 0.3;` | `artistic_inline`, `0.3`, exit `1` | Pass |
| Renamed alias gain | `const dim = 0.3; const albedo = c * dim;` | `artistic_alias`, `0.3`, `aliasChain: ['dim']`, exit `1` | Pass |
| Multiplied composed gain | `const a = 0.5; const b = 0.6; const albedo = c * a * b;` | `artistic_composed`, `0.3`, exit `1` | Pass |
| Generated shader mismatch | `aerial.core.glsl` `0.5` vs generated `0.99` | `generated_shader`, `fix_drift`, exit `1` | Pass |
| Standard transfer control | `const luma = c * 0.2126;` | `math_standard`, `keep_standard`, `owner: 'none'`, exit `0` | Pass |
| Real repository determinism | Two full runs on `862d7fe8d` | Byte-identical JSON, 0 drift, cites `wood.ts` (`0.3`) and `bevy/look/src/lib.rs` (`0.3024`) | Pass |

## Integration Gate for `#3508` (F)

After `#3506` (D), `#3507` (E) and `#3508` (F) land, rerun:

```sh
node scripts/art-direction/audit.mjs --fail-on-unexplained --format json
```

Every finding must resolve to `keep_standard` (with cited physical/math basis) or be removed/justified in its owning contract before closing epic `#3502`.
