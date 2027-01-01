# Art-Direction Look Adjustment Audit

The audit behind epic `#3502` / issues `#3596`, `#3607` and `#3618`. Run it for the current inventory.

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

Generated shader blocks delimited by `// @ashfox:generated-start <module>` / `// @ashfox:generated-end <module>` are verified via `emitShaderCore` from [emit.ts](../../packages/library/sdk/shader-core/emit.ts). The `sunVisibility` kernel has no generated copy: [sunVisibility.glsl](../../packages/library/sdk/three/adapters/v185/shaders/sunVisibility/sunVisibility.glsl) is its source, and the audit checks that file directly with the same purity rule, `assertPureKernel`. Manual projections (`voxelGi/canopyFoliage.glsl` and `voxelGi/voxelGi.glsl`) are noted separately because they do not carry generator markers yet.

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

## Verification & Negative Controls

Verified via [audit.test.mjs](../../scripts/art-direction/audit.test.mjs):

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
| Repo determinism & bucket consistency | Byte-identical JSON, 0 drift, 0 unresolved owners, 0 uncovered paths, `scannedFileCount >= 1000`, `byWorkstream` and `unexplainedCount` match `findings` (no positive lower bounds blocking cleanup to zero) | — |

## Integration Gate for `#3508` (F)

After `#3597` (B2), `#3598` (G), `#3599` (H), `#3600` (D2), `#3507` (E) and `#3508` (F) land, rerun:

```sh
node scripts/art-direction/audit.mjs --fail-on-unexplained --format json
```

Every remaining finding must resolve to `keep_standard` with cited physical/math basis, and `deadBindingCount`, `unconsumedWireCount`, `generatedMismatchCount`, `unresolvedPaths` and `uncoveredPaths` must all be `0` before closing epic `#3502`.
