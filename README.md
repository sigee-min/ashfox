# Ashfox

**Assets as Code.**

*One deterministic compiler. Five game-asset domains. Built for developers and coding agents.*

<p align="center">
  <a href="https://ashfox.io/#examples"><img src="assets/showcase/shared-creatures/griffin-build-replay.gif" alt="Griffin guardian assembled from Ashfox source, with articulated wings and golden armor" width="720"></a>
  <br>
  <sub>Griffin guardian · 6 motions · Build replays reconstructed from the finished models.</sub>
</p>

[**Asset Studio (211 stdlib + Live 3D/Audio) →**](https://ashfox.io/assets/) ·
[Docs](docs/README.md) ·
[Quick Start](#60-second-quick-start)

## Five Domains. Multi-Engine Output.

Author models, buildings, sprites, VFX, and stereo sound effects in unified `ashfox 1` `.ashfox` source files, version them in Git, and compile deterministic deliverables with runtime hooks and bindings:

| Domain | Authored in `.ashfox` | Compiled Outputs |
| --- | --- | --- |
| **Model** | Articulated skeletons, PBR surfaces, `taper`/`wedge`/`cylinder` geometry, procedural motions, `.hooks.json` anchors & colliders | `GLB` (`MSFT_lod` LOD0–2), `Three.js / Unity / Godot SDK`, `Minecraft` (`java_block`, `geckolib5`, `bedrock`) |
| **Structure** | Parametric block-grid buildings, modular interiors, roofs, cutaway views, zone & light metadata | `GLB` (`MSFT_lod` + `.structure.json`), `Three.js / Unity / Godot SDK`, `Minecraft` (`.nbt`) |
| **Sprite & Tile** | Pixel items, 9-slice UI panels, seamless terrain tiles, OKLCH hue-shifted ramps & normal maps | `PNG` (1× & tiled inspect sheets), `Three.js / Unity / Godot SDK`, `Minecraft` (`minecraft_java` resource pack) |
| **VFX** | Geometric primitives, voxel burst emitters, additive blend strips, dissolve flipbooks | `GLB` (`KHR_materials_unlit` + frame cues), `Three.js / Unity / Godot SDK`, `Minecraft` |
| **Sound** | Multi-voice true-stereo DSP synthesis, foley/impact/creature/UI/ambient presets, gapless loops | `WAV/OGG` (built-in Vorbis encoder), `Three.js / Unity / Godot SDK`, `Minecraft` (sound events) |

## 60-Second Quick Start

Install the standalone CLI (Node.js 24+, no account or API key required), explore the embedded standard library, validate sources, and emit a Three.js SDK bundle:

```sh
# 1. Install the CLI and scaffold a multi-domain starter workspace
npm install --save-dev https://github.com/sigee-min/ashfox/releases/download/v2.0.1/ashfox-cli.tgz
npx --no-install ashfox init assets

# 2. Search and inspect the 211 embedded std/ modules
npx --no-install ashfox library std search biped
npx --no-install ashfox library std list model/

# 3. Validate sources and compile outputs + Three.js runtime SDK
npx --no-install ashfox check assets/.ashfoxworkspace.mjs
npx --no-install ashfox build assets/.ashfoxworkspace.mjs --sdk three --json
```

See the [CLI Reference](https://ashfox.io/docs/guides/cli/), [Runtime SDKs guide](docs/guides/sdk.md), [Install guide](docs/guides/install.md), and [Agent workflow](docs/guides/agent-workflow.md) for live watch mode (`ashfox dev`), headless previews (`ashfox render`), and Unity/Godot/Minecraft delivery.

## Why Ashfox

| Capability | Ashfox (`.ashfox` compiler) | Non-deterministic 3D mesh generation |
| --- | --- | --- |
| **Determinism & Git Diffs** | Byte-stable builds from typed, reviewable source files | Stochastic output per run; no meaningful text diff |
| **Geometry & Rig Integrity** | Enforced `0.15u` OBB connectivity gate and canonical hand-grip alignment | Unchecked floating parts, fused joints, and misaligned weapon grips |
| **Expressions & Cutouts** | Binary cutout face masks and enforced expression overhang gate (`<= 0.5u`) | Clipping face planes, smeared UVs, and unverified blend shapes |
| **Audio Synthesis** | True-stereo DSP validated by psychoacoustic FFT spectral & stereo gates | Disconnected external audio tools with no frame-synced cues |
| **Standard Library** | 100%-verified 211-module `std/` library (`param`, `for`, `variant`) + LOD0–2 | One-off meshes without reusable contracts or runtime budgets |

## Showcase & Reproducible Sources

Inspect the compiled multi-domain [showcase workspace](showcase/) and compare native sources against their exported artifacts:

<details>
<summary>Watch the fox and goblin build replays</summary>

<p align="center">
  <img src="assets/showcase/shared-creatures/fox-build-replay.gif" alt="Red fox model build replay" width="360">
  <img src="assets/showcase/shared-creatures/goblin-build-replay.gif" alt="Goblin raider model build replay" width="360">
  <br>
  <sub>Build replays reconstructed from the finished models.</sub>
</p>
</details>

| Asset | Domain | Source | Output |
| --- | --- | --- | --- |
| Griffin guardian · 6 motions | Model | [griffin_boss.ashfox](showcase/assets/models/griffin_boss.ashfox) | [griffin.glb](assets/exports/griffin/griffin.glb) |
| Red fox · 3 motions | Model | [red_fox.ashfox](showcase/assets/models/red_fox.ashfox) | [fox.glb](assets/exports/fox/fox.glb) |
| Goblin raider · 4 motions | Model | [goblin_raider.ashfox](showcase/assets/models/goblin_raider.ashfox) | [goblin.glb](assets/exports/goblin/goblin.glb) |
| Sci-Fi Airlock | Structure | [scifi_airlock.ashfox](showcase/assets/structures/scifi_airlock.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=scifi_airlock) |
| Flame Cleave | VFX | [flame_cleave.ashfox](showcase/assets/vfx/flame_cleave.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=flame_cleave) |
| Iron sword | Sprite | [iron_sword.ashfox](showcase/assets/sprites/iron_sword.ashfox) | [sword.png](assets/readme/sword.png) |
| Claw strike | Sound | [claw_hit.ashfox](showcase/assets/sounds/claw_hit.ashfox) | [claw.wav](assets/docs/claw.wav) |

[Documentation](docs/README.md) ·
[DSL Reference](docs/language/README.md) ·
[Assets as Code Workflow](docs/guides/assets-as-code.md) ·
[Runtime SDKs](docs/guides/sdk.md) ·
[Contribute](.github/CONTRIBUTING.md) ·
[MIT License](LICENSE)
