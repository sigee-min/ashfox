# Terrain relief and foliage · #694

High tier, 1920 × 1080, 4× MSAA RGBA16F, Chrome WebGL 2 on Apple M4 Pro via ANGLE Metal. Focused fixtures use the compiled cobble road and leaf block atlas tiles. The terrain comparison toggles the runtime POM uniform on the same eight faces. The foliage comparison uses the original SDK at cab694317 and the updated SDK, with the same geometry, sun, textures and frame times.

| View | Before | After |
| --- | --- | --- |
| Grazing sun | [Flat](grazing0.png) | [Relief](grazing1.png) |
| Frontal view | [Flat](front0.png) | [Relief](front1.png) |
| Forest edge, three consecutive frames at 60 Hz | [Alpha test](strip0.png) | [Coverage](strip1.png) |
| Backlit canopy | [Original](canopy0.png) | [Warm transmission](canopy1.png) |

## Edge comparison

The frontal orthographic view spans four blocks across 1920 pixels. Each 128 px tile covers 480 px. For every pixel centre within 480/128 px of an integer face edge and the entire background, compare all four decoded bytes with zero tolerance. **0 of 291,328 protected pixels changed**. Inside the faces 1,493,395 pixels changed.

## GPU timing

Alternating off/on draws to the same target. Each variant gets 12 warmup frames and 60 valid samples with EXT_disjoint_timer_query_webgl2. Results in [milliseconds](metrics.json) exclude PNG readback. P95 differences are calculated before rounding. These timings cover the focused surfaces. Whole-world SwiftShader capture groups run separately in CI.

| Feature | Median before → after | P95 before → after | P95 increase |
| --- | --- | --- | --- |
| High POM with sun shadow | 3.442 → 4.420 | 3.459 → 4.436 | 0.978 |
| Ultra POM with sun shadow | 3.445 → 4.968 | 3.454 → 4.984 | 1.530 |
| High foliage | 2.206 → 2.305 | 2.216 → 2.313 | 0.097 |
