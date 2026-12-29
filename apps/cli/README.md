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

## Upgrade

Use `npx --no-install ashfox upgrade --check` to compare with the latest stable release.
Update project installs through npm. For a separate, user-owned installation,
run `npx --no-install ashfox install-direct --version <tag>` with a published tag.
Then run `node ~/.ashfox-direct/ashfox.cjs upgrade` or add `--version <tag>` to roll back.
See the [CLI guide](https://ashfox.io/docs/guides/cli/) for verification and skill replacement.

## Work in memory

With `render`, omit `--output` to receive binary media on stdout. Errors go to
stderr. Existing output files are refused.
Use `--stdin` or `--input-json` with `check` and
`render` to supply a self-contained source in memory.
See [render and check](https://ashfox.io/docs/guides/observe/).

## Build a project

A workspace configures sources, exports, runtime IDs and packs. From the
`my-game` starter directory, check the sources, build and verify the result:

```sh
npx --no-install ashfox check .ashfoxworkspace.mjs
npx --no-install ashfox build .ashfoxworkspace.mjs
npx --no-install ashfox check build/assets/compiler
```

Use your configured build directory for verification. Project commands return
JSON with diagnostics and exact immutable output paths. Stop on any nonzero exit
code. `check` and `build` discover ancestor configuration. `render` uses its explicit input.

- [Complete game example](https://ashfox.io/docs/guides/web-game/)
- [Project configuration](https://ashfox.io/docs/guides/workspace/)
- [Minecraft packs](https://ashfox.io/docs/guides/minecraft-packs/)
- [Formats and support matrix](https://ashfox.io/docs/guides/choose-a-format/)
- [CLI reference](https://ashfox.io/docs/guides/cli/)
- [Troubleshooting](https://ashfox.io/docs/guides/troubleshooting/)

The grouped starter keeps source under `assets/` and ignored output under root
`build/`. Customize `.ashfoxworkspace.mjs` and consume verified results with
`assets.mjs`. See the [repository convention](https://ashfox.io/docs/guides/repository-layout/).

## Procedural sound contract

Save the [layered sound example](https://ashfox.io/docs/guides/sounds/) as
`bell_pattern.ashfox`. Its `voice` blocks define the instruments, `seq` schedules
their steps and `master` sets the loudness target and peak limit.

```sh
npx --no-install ashfox check bell_pattern.ashfox
npx --no-install ashfox build bell_pattern.ashfox --json
```
