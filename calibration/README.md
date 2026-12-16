# Three-way WebGL2 model calibration evidence for #2582

Matched WebGL2 renders and audit measurements comparing:

- **Parent (`parent`)**: `origin/main` `6be68b8c30f7f655b5fd2c0e1203fd9f24351432`
- **Lift removal alone (`lift`)**: `5d6930e8342ac097cd72e5ada551e42135aba09a` with `docs/showcase/assets/models/finishes/clockwork_tram.ashfox` and `docs/showcase/outpost/assets/module/hull/enamel.ashfox` restored to `6be68b8c30f7f655b5fd2c0e1203fd9f24351432`
- **Final palette (`final`)**: `5d6930e8342ac097cd72e5ada551e42135aba09a`

Renderer: Chrome `159.0.8154.59`, `WebGL 2.0 (OpenGL ES 3.0 Chromium)`, `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (LLVM 10.0.0) (0x0000C0DE)), SwiftShader driver)` via `ashfox render` (`640 x 360`, DPR 1, `--look modern_daylight --quality high`; `--view portrait` for `clockwork_tram`, default view for `phase_console` and `probe_pilot`).

Strip order left to right: **Parent** | **Lift removal alone** | **Final palette** (2 px divider, zero resampling).

- `clockwork_tram-full.png` (`1924 x 360`), `clockwork_tram-enamel-crop.png` (`772 x 208`, native crop `x=196, y=104, w=256, h=208`)
- `phase_console-full.png` (`1924 x 360`), `phase_console-crop.png` (`796 x 280`, native crop `x=188, y=44, w=264, h=280`)
- `probe_pilot-full.png` (`1924 x 360`), `probe_pilot-crop.png` (`544 x 232`, native crop `x=236, y=112, w=180, h=232`)
