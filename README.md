# Ashfox

**Assets as Code.**

*One deterministic compiler. Five game-asset domains. Built for developers and coding agents.*

[**Asset Studio (35 works with live previews) →**](https://ashfox.io/assets/) ·
[Interactive Examples](https://ashfox.io/#stage) ·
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

Inspect the native `.ashfox` sources in the [showcase workspace](docs/showcase/) or preview the compiled 3D, 2D, and audio outputs live in [Asset Studio](https://ashfox.io/assets/):

| Asset | Domain | Source | Live Preview |
| --- | --- | --- | --- |
| Tideline heron | Model | [tideline_heron.ashfox](docs/showcase/assets/models/tideline_heron.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=tideline_heron) |
| Tidal observatory | Structure | [tidal_observatory.ashfox](docs/showcase/assets/structures/tidal_observatory.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=tidal_observatory) |
| Lantern harbor | World | [lantern_harbor.ashfox](docs/showcase/assets/worlds/lantern_harbor.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=lantern_harbor) |
| Spore bloom | VFX | [spore_bloom.ashfox](docs/showcase/assets/vfx/spore_bloom.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=spore_bloom) |
| Wayfinder dial | Sprite | [wayfinder_dial.ashfox](docs/showcase/assets/sprites/wayfinder_dial.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=wayfinder_dial) |
| Reed mat | Tile | [reed_mat.ashfox](docs/showcase/assets/sprites/reed_mat.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=reed_mat) |
| Evening marsh | Sound | [evening_marsh.ashfox](docs/showcase/assets/sounds/evening_marsh.ashfox) | [Asset Studio](https://ashfox.io/assets/?asset=evening_marsh) |

[Documentation](docs/README.md) ·
[DSL Reference](docs/language/README.md) ·
[Assets as Code Workflow](docs/guides/assets-as-code.md) ·
[Runtime SDKs](docs/guides/sdk.md) ·
[Contribute](.github/CONTRIBUTING.md) ·
[MIT License](LICENSE)
