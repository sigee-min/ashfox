# WebGL2 captures for Ashfox 2583

Parent `fbd13cd4e85d72ba5ca14d63b39d92104b329ca7` and PR `3febc5e7e7933353bcce22cd6c093cba49f12af1` were rendered in Chrome with ANGLE Metal on Apple M4 Pro. The links below open side-by-side sequences with 512 × 512 full views and 224 × 224 unscaled crops. Crops start at (144,144) except for the splashes at (16,48).

## Reproduce

Copy the six harness files in this directory to /tmp. Run these commands from the respective checkouts with repository dependencies installed and Chrome for macOS available.

```sh
# Parent
bash /tmp/both2583.sh before oldworld
# PR
bash /tmp/both2583.sh after newworld
```

The [standalone exporter](render2583.cjs) compiles the showcase recipes with their authored seeds. Ring and sphere dome controls use seed 1 and the same base recipe. The [viewer](view2583.js) poses exported GLBs directly with the repository loader. The camera is at (2,2.8,4), aimed at (0,0.35,0), with a 38° field of view and no lights or post processing. Both builds use the same unlit settings. Times are normalized to clip duration.

The [world renderer](world2583.js) uses the SDK atmosphere, an HDR target, bloom at threshold 1 and intensity 0.45, a 50° camera, opaque ground and a pillar intersecting the emitters. Both builds use [the same lighting](newworld/atmo.json), fixed wind, three ambient emitters with seeds ash25830–2, deterministic weather slots and 0.125 s updates. The bloom and splash cameras are closer. Weather uses the rain or ashfall profile from each build. Mobile disables splashes by design.

Each sample follows a warm-up render. GPU ms uses EXT_disjoint_timer_query_webgl2 over five standalone or three world renders. Frame ms includes a synchronous one-pixel readback per batch. Both are divided by the batch size. These are separate clocks. Tables show median milliseconds per render across sampled times, with total renderer calls including opaque geometry and post passes. GPU timings include the whole view and vary with machine load. The raw logs include per-frame triangles, controller stats and timings for [parent effects](before/result.json), [PR effects](after/result.json), [parent worlds](oldworld/world.json) and [PR worlds](newworld/world.json).

## Standalone

Decoded atlas bytes are the sum of PNG widths × heights × 4 from the GLBs. Key bytes include padded RGBA32F tracks. Each measured GLB is smaller and submits fewer triangles and draws. The three showcase atlases grow by one 1,024-byte sprite each. Each burst submits 15 slots, while controls submit one surface each.

| Sequence | Atlas B parent → PR | PR key B | GLB B parent → PR | Draws | Triangles | Frame ms | GPU ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| [prismatic_ripple](prismatic_ripple.md) | 49152 → 50176 | 5728 | 112052 → 37684 | 8 → 4 | 1872 → 102 | 0.480 → 0.200 | 0.220 → 0.020 |
| [aurora_pulse](aurora_pulse.md) | 49152 → 50176 | 5168 | 203204 → 49400 | 8 → 4 | 4968 → 318 | 0.560 → 0.180 | 0.249 → 0.034 |
| [firefly_spiral](firefly_spiral.md) | 32768 → 33792 | 7104 | 143808 → 48636 | 6 → 3 | 2792 → 182 | 0.480 → 0.160 | 0.157 → 0.030 |
| [ring](ring.md) | 16384 → 16384 | 80 | 29644 → 6928 | 2 → 1 | 768 → 48 | 0.300 → 0.140 | 0.114 → 0.017 |
| [dome](dome.md) | 16384 → 16384 | 80 | 93092 → 16328 | 2 → 1 | 2048 → 128 | 0.280 → 0.160 | 0.115 → 0.023 |

## World tiers

PR counts show precipitation + splashes or ambient slots. Weather has its own tier allocation. Ambient uses one shared 4,096-byte sprite atlas. Weather uses procedural streaks and rings with zero sprite atlas bytes. All tiers allow eight effect draws. The static key and atlas data are bound at setup, with no per-frame copies of standalone instance data.

| Sequence | Tier | PR slots / cap | Atlas B | PR effect draws | Total draws | Frame ms | GPU ms |
|---|---|---:|---:|---:|---:|---:|---:|
| [rain](rain-mobile.md) | mobile | 737 / 1024 | 0 | 1 | 8 → 8 | 0.667 → 0.633 | 0.407 → 0.399 |
| [ashfall](ashfall-mobile.md) | mobile | 614 / 1024 | 0 | 1 | 7 → 8 | 0.667 → 0.633 | 0.401 → 0.398 |
| [ambient](ambient-mobile.md) | mobile | 132 / 4096 | 4096 | 3 | 10 → 10 | 0.700 → 0.667 | 0.448 → 0.420 |
| [splash](splash-mobile.md) | mobile | 737 / 1024 | 0 | 1 | 8 → 8 | 0.533 → 0.500 | 0.265 → 0.259 |
| [bloom](bloom-mobile.md) | mobile | 132 / 4096 | 4096 | 3 | 10 → 10 | 0.700 → 0.700 | 0.440 → 0.406 |
| [rain](rain-balanced.md) | balanced | 2360 + 589 / 4096 | 0 | 2 | 17 → 17 | 1.233 → 1.300 | 1.747 → 1.280 |
| [ashfall](ashfall-balanced.md) | balanced | 2458 / 4096 | 0 | 1 | 15 → 16 | 1.100 → 1.167 | 1.656 → 1.556 |
| [ambient](ambient-balanced.md) | balanced | 132 / 16384 | 4096 | 3 | 18 → 18 | 1.200 → 1.300 | 1.861 → 1.755 |
| [splash](splash-balanced.md) | balanced | 2360 + 589 / 4096 | 0 | 2 | 17 → 17 | 0.933 → 0.933 | 1.171 → 1.101 |
| [bloom](bloom-balanced.md) | balanced | 132 / 16384 | 4096 | 3 | 18 → 18 | 1.500 → 1.467 | 2.094 → 2.242 |
| [rain](rain-high.md) | high | 4719 + 1179 / 8192 | 0 | 2 | 19 → 19 | 1.533 → 1.500 | 2.192 → 2.489 |
| [ashfall](ashfall-high.md) | high | 4915 / 8192 | 0 | 1 | 17 → 18 | 1.500 → 1.467 | 2.128 → 2.111 |
| [ambient](ambient-high.md) | high | 132 / 32768 | 4096 | 3 | 20 → 20 | 1.667 → 1.600 | 2.631 → 2.397 |
| [splash](splash-high.md) | high | 4719 + 1179 / 8192 | 0 | 2 | 19 → 19 | 1.367 → 1.333 | 1.820 → 2.215 |
| [bloom](bloom-high.md) | high | 132 / 32768 | 4096 | 3 | 20 → 20 | 1.800 → 1.733 | 3.251 → 3.083 |
| [rain](rain-ultra.md) | ultra | 9748 + 2048 / 16384 | 0 | 2 | 23 → 23 | 1.633 → 1.600 | 2.774 → 2.648 |
| [ashfall](ashfall-ultra.md) | ultra | 9830 / 16384 | 0 | 1 | 21 → 22 | 1.500 → 1.533 | 2.841 → 2.265 |
| [ambient](ambient-ultra.md) | ultra | 132 / 65536 | 4096 | 3 | 24 → 24 | 1.733 → 1.700 | 2.606 → 2.399 |
| [splash](splash-ultra.md) | ultra | 9748 + 2048 / 16384 | 0 | 2 | 23 → 23 | 1.433 → 1.433 | 1.984 → 2.187 |
| [bloom](bloom-ultra.md) | ultra | 132 / 65536 | 4096 | 3 | 24 → 24 | 1.900 → 1.800 | 3.492 → 2.745 |
