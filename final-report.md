# Ashfox #693 final verification

The Three.js screen composite retains the existing ACES Filmic curve and authored grade in a lazily populated, trilinearly sampled RGBA16F lookup. The shader applies exposure before the lookup and keeps GTAO, bloom, vignette, underwater tint, and the display transfer in the original order. The screen pass remains one draw. The lookup allocates 2.10 MiB per active post processor in addition to the tier's render targets.

## Apple M4 Pro, Chrome ANGLE Metal, high at 1920×1080

Twelve warmup frames and 60 isolated submissions per group used the same compiled scene inputs and disjoint timer query harness as the original report. All three views returned WebGL error 0. Values are p95 milliseconds, before → after.

| Showcase | GTAO ≤1.20 | Bloom ≤0.60 | Composite ≤0.30 |
| --- | ---: | ---: | ---: |
| Metro Crossing, night | 0.272 → 0.269 | 0.377 → 0.379 | 0.414 → 0.289 |
| Thornhold Basin, noon | 0.320 → 0.322 | 0.426 → 0.426 | 0.415 → 0.291 |
| Aethelgard Openworld, golden hour | 0.309 → 0.310 | 0.410 → 0.410 | 0.414 → 0.289 |

A preceding passing run had composite p95 values of 0.288, 0.291, and 0.286 ms. One intermediate repeat measured Thornhold at 0.335 ms p95 with a 0.290 ms p50.

## Capture evidence

| Showcase | Main | Updated post stack | Maximum RGB8 channel delta against the previous tiered shader |
| --- | --- | --- | ---: |
| Metro Crossing, night | [PNG](metro_crossing-before.png) | [PNG](metro_crossing-after.png) | 2 |
| Thornhold Basin, noon | [PNG](thornhold_basin-before.png) | [PNG](thornhold_basin-after.png) | 2 |
| Aethelgard Openworld, golden hour | [PNG](aethelgard_openworld-before.png) | [PNG](aethelgard_openworld-after.png) | 1 |

The RGB8 comparison used the same camera, world assets and authored look on both sides. The 99th percentile absolute RGB8 channel delta was 1 in each view.

## Local checks

- SwiftShader Metro night passed in 59.651 s. World atmosphere night passed in 72.293 s.
- Focused engine-core world post tests, scoped TypeScript, Prettier, SDK parity, complexity and deadcode passed.
- GitHub Actions owns the remaining suites and release checks.
