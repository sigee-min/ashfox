# Art-Direction Look Adjustment Audit

Authoritative baseline report for epic `#3502` / issue `#3503` measured at commit `862d7fe8d`.

## Purpose and Contract

[audit.mjs](../../scripts/art-direction/audit.mjs) emits a deterministic JSON or Markdown inventory of look adjustments across tracked DSL modules, standard recipes, compiler code, texture/PBR bakers, glTF exporters, asset-build game/preview paths, manifest defaults, shader-core sources, generated engine shaders, Three.js SDK, Render Core and Bevy Rust SDK.

Each finding records:

- `path`, `line`, `symbol`, `category`, `domain`
- `expression`, `foldedValue`, `aliasChain`
- `inputUnit`, `outputUnit`, `colorSpace`
- `provenance` (`math_standard`, `non_look_homonym`, `artistic_inline`, `artistic_alias`, `artistic_composed`, `authored_default`, `stage_override`, `generated_shader`)
- `consumers` (downstream relative importers)
- `disposition` (`keep_standard`, `remove_or_justify`, `fix_drift`)
- `owner` (`D`, `E`, `F`, `none`, or `unresolved`)
- `blockedByPr` / `blockedByIssue` (optional open-PR collision record keeping ownership acyclic)

No permanent grandfather list or path exemption exists. Standard mathematical and transfer coefficients (IEC 61966-2-1 sRGB transfer, ITU-R BT.709 luminance weights, dielectric F0 / water Fresnel, Rayleigh/Mie phase constants, `pi`, 8-bit channel scale) are separated from artistic choices via `provenance: "math_standard"` and `disposition: "keep_standard"`. Non-look identifier homonyms (e.g. modulo plank grid offset `seam`, terrain `smoothstep(..., radius)` ramp, hydrology `grade`, procedural vault `Math.sin * Math.cos * roughness`) are separated via semantic (non-path) rules with `provenance: "non_look_homonym"` and `disposition: "keep_standard"`.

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
| Unexplained artistic / default / stage adjustments | 445 |
| Generated shader mismatches | 0 |
| Standard math / transfer constants (control) | 34 |
| Non-look homonyms (data rule, `keep_standard`) | 4 |
| Unresolved owner paths | 0 |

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
| D | `#3506` | 316 |
| E | `#3507` | 6 |
| F | `#3508` | 123 |
| `none` (standard math/transfer + non-look homonyms) | — | 38 |
| `unresolved` | — | 0 |

### Findings by Provenance

| Provenance | Count |
| --- | ---: |
| `artistic_alias` | 2 |
| `artistic_composed` | 14 |
| `artistic_inline` | 401 |
| `authored_default` | 5 |
| `math_standard` | 34 |
| `non_look_homonym` | 4 |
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

## Reconciled Path Ownership

Collision check performed against all open PRs on `sigee-min/ashfox` (`#2428`, `#2744`, `#3461`, `#3462`, `#3464`, `#3482`, `#3489`, `#3498`, `#3501`, `#3509`, `#3510`). Ownership is encoded directly in `OWNER_RULES` (plus `BLOCKING_PR_RULES` for open-PR collision tracking) in [audit.mjs](../../scripts/art-direction/audit.mjs). Note: `origin/main` has advanced to `11101e3ef` (PR `#3458`), which touches none of the paths in this PR.

### Reconciled Look Candidates (10 Paths / 16 Findings -> 0 Unresolved)

| Path | Line | Symbol | Signal | Owner Issue | Colliding PR |
| --- | ---: | --- | --- | --- | --- |
| `packages/engine-core/src/compiler/program/asset/texturePbr.ts` | 22 | `roughness` | `roughness: 0.88` default | D (`#3506`) | None |
| `packages/engine-core/src/compiler/program/asset/texturePbr.ts` | 165 | `aoByte` | `AO_BYTES[ao[src]!] ?? 140` | D (`#3506`) | None |
| `packages/engine-core/src/compiler/sprite/rasterMaterial.ts` | 598 | `<expr>` | `s.contrast * 1.4` | D (`#3506`) | None |
| `packages/engine-core/src/compiler/sprite/rasterMaterial.ts` | 599 | `<expr>` | `extraTone * 0.45` | D (`#3506`) | None |
| `packages/engine-core/src/export/targets/gltf/structure/structureAtlas.ts` | 105 | `roughness` | `tex.pbr?.roughness ?? 0.88` (4 consumers) | E (`#3507`) | None |
| `packages/render-core/src/diorama.ts` | 39 | `<expr>` | `surface.roughness[i] ?? 0.88` | E (`#3507`) | None |
| `packages/engine-core/src/compiler/structure/interior/mesh.ts` | 340 | `<expr>` | `clamp01((ao + w * 0.72) * tr)` | F (`#3508`) | PR `#3501` (`#3492`) — acyclic; remove/verify after `#3501` merges |
| `packages/engine-core/src/compiler/structure/interior/mesh.ts` | 341 | `<expr>` | `clamp01((ao + w * 0.44) * tg)` | F (`#3508`) | PR `#3501` (`#3492`) — acyclic; remove/verify after `#3501` merges |
| `packages/engine-core/src/compiler/structure/interior/mesh.ts` | 342 | `<expr>` | `clamp01((ao + w * 0.14) * tb)` | F (`#3508`) | PR `#3501` (`#3492`) — acyclic; remove/verify after `#3501` merges |
| `packages/engine-core/src/export/targets/gltf/world/worldCanopy.ts` | 37 | `tint` | `0.86 + mistAlpha * 0.14` | F (`#3508`) | None |
| `packages/engine-core/src/export/targets/gltf/world/worldSubVoxel.ts` | 61 | `access` | `0.65 + (v / 255) * 0.35` (`255 * 0.35`) | F (`#3508`) | None |
| `packages/engine-core/src/export/targets/gltf/world/worldWindowLod.ts` | 80 | `<expr>` | `emissive[i] * 0.85` | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/index.ts` | 51 | `lantern` | `SUBVOXEL_KIND_COVERAGE.lantern: 0.15` (occupancy fraction, under `voxelGi/`) | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/lpvSolver.ts` | 267 | `br` | `LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT` (`0.1625`) | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/lpvSolver.ts` | 268 | `bg` | `LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT` (`0.1625`) | F (`#3508`) | None |
| `packages/library/sdk/spec/voxelGi/lpvSolver.ts` | 269 | `bb` | `LPV_BOUNCE_REFLECT * LPV_DIRECT_WEIGHT` (`0.1625`) | F (`#3508`) | None |

PR `#3501` replaces the inline `w * 0.72` / `0.44` / `0.14` warm light weights in `interior/mesh.ts` with `wr` / `wg` / `wb` from `bakeRoomSurfaceLighting`, so `#3508` verifies or cleans up after `#3501` merges.

### Non-Look Homonyms (4 Paths / 4 Findings, Semantic Data Rule -> `keep_standard`)

Classified via `NON_LOOK_HOMONYM_RULES` (category + code syntax, no path exemptions) with `provenance: "non_look_homonym"`, `disposition: "keep_standard"`, and `owner: "none"`:

| Path | Line | Symbol | Actual Meaning & Rule |
| --- | ---: | --- | --- |
| `packages/engine-core/src/compiler/structure/interior/shellFloor.ts` | 63 | `seam` | Integer plank grid offset (`\bseam\s*=\s*[^;]*%`) |
| `packages/engine-core/src/compiler/world/pcg/macro.ts` | 137 | `ramp` | Spatial terrain heightfield `smoothstep` ramp (`\bsmoothstep\s*\([^)]*radius`) |
| `packages/engine-core/src/compiler/world/pcg/routes.ts` | 402 | `drainageFlow` | Road slope (`grade`) driving drainage flow (`\bdrainage\w*|\bflowFlux\b`) |
| `packages/engine-core/src/export/targets/gltf/world/worldSubCuts.ts` | 35 | `relief` | Vault height perturbation amplitude (`\bMath\.sin\s*\([^)]*\)\s*\*\s*Math\.cos\s*\([^)]*\)\s*\*\s*roughness\b`) |

## Verification & Negative Controls

Verified via [audit.test.mjs](../../scripts/art-direction/audit.test.mjs) (all 7 cases pass):

| Case | Reproducible Input | Expected | Observed |
| --- | --- | --- | --- |
| Inline gain | `const albedo = c * 0.3;` | `artistic_inline`, `0.3`, exit `1` | Pass |
| Renamed alias gain | `const dim = 0.3; const albedo = c * dim;` | `artistic_alias`, `0.3`, `aliasChain: ['dim']`, exit `1` | Pass |
| Multiplied composed gain | `const a = 0.5; const b = 0.6; const albedo = c * a * b;` | `artistic_composed`, `0.3`, exit `1` | Pass |
| Generated shader mismatch | `aerial.core.glsl` `0.5` vs generated `0.99` | `generated_shader`, `fix_drift`, exit `1` | Pass |
| Standard transfer control | `const luma = c * 0.2126;` | `math_standard`, `keep_standard`, `owner: 'none'`, exit `0` | Pass |
| Non-look homonym control | `const ramp = smoothstep(-f.radius * 0.55, f.radius * 0.55, u);` | `non_look_homonym`, `keep_standard`, `owner: 'none'`, exit `0` | Pass |
| Real repository determinism | Two full runs on `862d7fe8d` | Byte-identical JSON, 0 drift, 0 unresolved, 4 non-look homonyms, cites `wood.ts` (`0.3`), `bevy/look/src/lib.rs` (`0.3024`), and `interior/mesh.ts` (`blockedByPr: '#3501'`) | Pass |

## Integration Gate for `#3508` (F)

After `#3506` (D), `#3507` (E) and `#3508` (F) land, rerun:

```sh
node scripts/art-direction/audit.mjs --fail-on-unexplained --format json
```

Every finding must resolve to `keep_standard` (with cited physical/math basis) or be removed/justified in its owning contract before closing epic `#3502`.
