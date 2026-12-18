# Visual Evidence for PR #2701 (Closes #2698)

Evidence-only orphan branch for `sigee-min/ashfox#2701` (`fix/nightly-webgl2-lighting-and-playback`, head `87789b67e`). This branch is unmerged and can be safely deleted after PR #2701 merges.

All frames were captured in real Chrome WebGL2 with fixed exposure (`1.0`) and `THREE.NeutralToneMapping`.

## 1. Studio Looks (`box_demo`, 192×160, 16,247 common foreground pixels)

| Frame | Mean Foreground RGB | Delta vs `sunlit_voxel` (`> 3` threshold) |
| --- | --- | --- |
| `pr-2701/studio/box_demo_sunlit_voxel.png` | `(144.66, 103.04, 55.97)` | Reference (`0` px self-control) |
| `pr-2701/studio/box_demo_golden_hour.png` | `(145.03, 90.31, 36.29)` | `dR = 0` (`max 3`), `dG = 16,247` (`max 17`), `dB = 16,247` (`max 27`), `maxRGB = 16,247` (> 50, PASS) |
| `pr-2701/studio/box_demo_moonlit_lantern.png` | `(48.04, 27.15, 20.72)` | `maxRGB = 16,247` (`max |ΔR| = 119, |ΔG| = 94, |ΔB| = 48`, PASS) |

## 2. Night Glazing (`before_017` vs `after_085`)

| View (resolution) | Metric | Before (`near = 0.17`) | After (`near = 0.85`) |
| --- | --- | --- | --- |
| `boulevard_night_axis.png` (720×450, FOV 62°) | Day-masked lit windows `[L, R]` | `[9, 91]` (fail) | `[81, 177]` (pass) |
| `boulevard_night_axis.png` (720×450, FOV 62°) | `meanLuma` / `p90` / `clippedPx` (`>=254`) | `36.55` / `64.10` / `3` | `36.81` / `65.03` / `3` |
| `village_lodge_interior_closeup.png` (720×450, FOV 60°, 4.5 m outside `lodge` east window) | Full frame `meanLuma` / `p90` / `clippedPx` | `77.35` / `123.03` / `18` | `77.78` / `126.05` / `18` |
| `village_lodge_interior_closeup.png` window pane `[298..488, 110..235]` (23,750 px) | `meanLuma` / `p50` / `p90` / `meanRgb` / `clippedPx` | `115.14` / `119.29` / `131.36` / `(108.4, 119.8, 88.6)` / `11` | `120.97` / `126.77` / `138.34` / `(120.0, 124.3, 90.7)` / `11` |
| `village_plaza_night.png` (960×600, FOV 60°) | `meanLuma` / `p90` / `p99` / `clippedPx` | `62.44` / `120.40` / `210.72` / `146` | `62.45` / `120.55` / `210.72` / `146` |

## 3. Same Facade Across Live Engine LOD0 → LOD1 Transition (`cbd_boulevard` chunk `c_1_1`, 720×450, fixed FOV 48°)

- **LOD0 (near)**: `camPos = [-103.04, 30, -30.28]`, camera-to-AABB `dist = 39.04 m` (`activeLod = 0`, `world_window_glass_*`)
- **LOD1 (far)**: `camPos = [-104.96, 30, -29.72]`, camera-to-AABB `dist = 40.96 m` (`activeLod = 1`, `world_window_distant_*`)

| Same `c_1_1` window region (`LOD0` crop → `LOD1` crop) | Before (`0.17`) LOD0 → LOD1 mean luma (jump / ratio) | After (`0.85`) LOD0 → LOD1 mean luma (jump / ratio) | Jump change (`0.85` vs `0.17`) |
| --- | --- | --- | --- |
| Mid warm window (`[336..352, 162..174]` → `[337..352, 164..175]`) | `34.55` → `132.30` (`+97.75`, `3.83×`) | `48.44` → `132.30` (`+83.86`, `2.73×`) | `-13.89` (`-14.2%`, smaller jump) |
| Lower cyan window (`[336..352, 266..279]` → `[337..352, 265..277]`) | `36.16` → `135.01` (`+98.85`, `3.73×`) | `50.11` → `135.01` (`+84.90`, `2.69×`) | `-13.95` (`-14.1%`, smaller jump) |
| Vertical facade window column (`[336..352, 10..285]` → `[337..352, 18..283]`) | `31.18` → `41.98` (`+10.80`, `1.35×`) | `36.32` → `41.98` (`+5.66`, `1.16×`) | `-5.14` (`-47.6%`, smaller jump) |
| 3D-projected facade probe box (`[343..383, 132..295]` → `[344..382, 136..292]`) | `31.24` → `41.76` (`+10.52`, `1.34×`) | `32.78` → `41.76` (`+8.98`, `1.27×`) | `-1.54` (`-14.6%`, smaller jump) |
