# Ashfox #807 weather VFX verification

Camera-local GPU precipitation (rain streaks, rain surface splashes, and drifting snowfall) with lazy 64×64 top-down roof/bridge occlusion, shared `ambientParticlesMax` particle budgeting, and clip-space/near-plane frustum culling verified on Apple M4 Pro at 1920×1080 on the `high` quality tier.

## Apple M4 Pro, Chrome ANGLE Metal, `high` at 1920×1080

Twelve warmup frames and 60 isolated submissions per group ran against the compiled showcase worlds through the Three.js runtime (`createAshfoxRuntime` + `loadWorld` + `world.render`) with `EXT_disjoint_timer_query_webgl2`. All runs returned WebGL error 0. Occlusion-update groups moved the camera across the 0.5 m occlusion grid cell boundary on every measured frame (72/72 occlusion re-bakes + texture uploads).

| Showcase & Weather | Weather Draws (≤2) | Active Weather Particles | Weather GPU p50 / p95 (Occlusion Update, ≤0.40 ms) | Weather GPU p50 / p95 (Steady) | Full-Frame GPU p50 / p95 | Sustained GPU FPS (≥60) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `metro_crossing`, heavy rain (`night`, `arcade_shophouse` street) | 2 | 6,554 rain + 1,638 splashes (8,192) | 0.115 / 0.174 ms | 0.217 / 0.307 ms | 11.94 / 12.26 ms | 83.8 FPS |
| `frostspire_basin`, `snowstorm` (`noon`, `alpine_slope_trees`) | 1 | 6,942 snow | 0.108 / 0.124 ms | 0.243 / 0.252 ms | 9.88 / 10.56 ms | 100.1 FPS |

## Framebuffer `THREE.FrontSide` Rain Streak & Roof Occlusion Verification

Rendering `createWorldWeatherController` (`quality: 'high'`, `rainIntensity: 1`, `THREE.FrontSide`) against a black background with a level camera and an occluding roof over `x < -0.5` produced:

- Exposed open-sky region (`x >= 0`): **50,101** non-zero rain streak framebuffer pixels (confirming CCW front-facing streak quads pass `THREE.FrontSide` culling).
- Sheltered region beneath roof (`x < -0.5`): **0** rain streak pixels.
- `metro_crossing` occlusion probe: `isOccludedAt(-17, 10.5, -31)` (under `arcade_shophouse` roof) = `true`; `isOccludedAt(-23, 10.5, -22)` (open street) = `false`.
- WebGL error: `0`.

## Capture Evidence (1920×1080, `high`)

| Scene | View | Capture |
| --- | --- | --- |
| `metro_crossing` heavy rain (night) | Street with `arcade_shophouse` overhang, wind-slanted rain streaks, and wet-street splashes | [PNG](metro_crossing_arcade_rain_night.png) |
| `metro_crossing` heavy rain (golden hour) | Same street and `arcade_shophouse` view under warm overcast lighting | [PNG](metro_crossing_arcade_rain_golden.png) |
| `frostspire_basin` snowfall (noon) | `alpine_slope_trees` under `snowstorm` precipitation | [PNG](frostspire_basin_snowfall.png) |
