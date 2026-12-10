# Ashfox CLI

The open-source Assets as Code toolkit for voxel games. Define models, textures
and sounds as `.ashfox` source, version them in Git, and build them with Ashfox. Check one asset, render it from a chosen angle, and export files or
pass bytes directly to your game pipeline. Node.js 24 or newer is required.

## Install and start

Install the latest published CLI using the [installation guide](https://ashfox.io/docs/guides/install/).
This package includes an offline starter matching its compiler:

```sh
npx --no-install ashfox --version
npx --no-install ashfox doctor
npx --no-install ashfox init my-game
npx --no-install ashfox build my-game/.ashfoxworkspace.mjs --json
```

Run `--help` for a short command guide or `doctor --json` for the machine contract.
`init` requires a new folder under an existing parent and never modifies an
existing folder or npm project. No network access is required for initialization.
Missing optional tools in `doctor` do not prevent normal exports.

Rendering and GIF output require Chrome or Chromium. Ordinary checking and
GLB/PNG/WAV/OGG exports require no external tools.
Use `ASHFOX_CHROME_PATH` to select Chrome or Chromium when needed.
See [installation and platform notes](https://ashfox.io/docs/guides/install/).

## Work in memory

Omit `--output` to receive binary media on stdout. Errors go to stderr; existing
output files are refused. Use `--stdin` or `--input-json` with `check`, `render`,
and `export` to load and render source in memory without touching disk. File imports
resolve beneath the input directory; memory inputs supply their complete graph.
See [render and check](https://ashfox.io/docs/guides/observe/).

## Build a project

An optional `.ashfoxworkspace` configures sources, exports, runtime IDs and packs.
From an installed project folder:

```sh
npx --no-install ashfox check .ashfoxworkspace
npx --no-install ashfox build .ashfoxworkspace
npx --no-install ashfox check dist/build
```

Use your configured build directory for verification. Project commands return
JSON with diagnostics and exact immutable output paths. Stop on any nonzero exit
code. `check` and `build` discover ancestor configuration; single-asset observation
and export always use their explicit input.

- [Complete game example](https://ashfox.io/docs/guides/web-game/)
- [Project configuration](https://ashfox.io/docs/guides/workspace/)
- [Minecraft packs](https://ashfox.io/docs/guides/minecraft-packs/)
- [Formats and support matrix](https://ashfox.io/docs/guides/choose-a-format/)
- [CLI reference](https://ashfox.io/docs/guides/cli/)
- [Troubleshooting](https://ashfox.io/docs/guides/troubleshooting/)

The grouped starter keeps source under `asset/` and ignored output under root
`build/`. Customize `.ashfoxworkspace.mjs` and consume verified results with
`assets.mjs`. See the [repository convention](https://ashfox.io/docs/guides/repository-layout/).

## Procedural sound contract

Native sounds define reusable `voices`, finite `sequences`, scalar-or-curve
controls, seeded event variation and optional baked loops. Sources include
noise, FM, vocal, chirp and modal resonator. `output.gainDb` is fixed; excess
peak fails instead of being normalized away. `ashfox doctor --json` reports the
sound contract fingerprint. Legacy layers, pitch pairs, sweeps and RMS targets
are rejected; use the current sound syntax reference.

`ashfox check sound.ashfox` reports raw and delivered frames, decoded PCM
statistics and playback intent. A standalone loop WAV requires the consumer to
enable full-buffer looping; `game_assets` WAV manifests preserve that intent.
Loop OGG and Minecraft delivery fail explicitly. One-shot OGG remains supported.

Use `ashfox dev` to listen to sound variants. Playback stops when another
preview finishes loading or when the viewer closes.
