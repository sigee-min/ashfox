# CLI reference

After [installation](install.md), use `ashfox` in the consuming project. All examples run the installed local executable with `npx --no-install`.

| Command                                                                                                                                                                                  | Input                                                                                                                                                           | Result                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--help` / `help`                                                                                                                                                                        | None                                                                                                                                                            | Human-readable command guide                                                                                                                                                                                                                    |
| `<command> --help` / `help <command>`                                                                                                                                                    | Command name                                                                                                                                                    | That command's usage and options (exit 0)                                                                                                                                                                                                       |
| `--version`                                                                                                                                                                              | None                                                                                                                                                            | Product version                                                                                                                                                                                                                                 |
| `init <new-folder> [--json]`                                                                                                                                                             | New folder                                                                                                                                                      | Offline canonical starter sources (`assets/{models,sprites,sounds,structures,module}/`)                                                                                                                                                         |
| `doctor [--json]`                                                                                                                                                                        | None                                                                                                                                                            | Runtime readiness and machine-readable contract                                                                                                                                                                                                 |
| `check <input> [--json] [--no-cache] [--stdin] [--input-json] [--name <name>]`                                                                                                           | `.ashfox` entry, `.ashfoxworkspace`, `.ashfoxworkspace.mjs`, or build folder                                                                                    | Source validation, inspection, quality audit, or build integrity check                                                                                                                                                                          |
| `render <input> [--view <name> ...] [--camera <preset>] [--camera-set key=value] [--look <preset>] [--quality <tier>] [--equip <slot>=<path-or-id>] [--output <file-or-dir>] [--stdin] [--input-json] [--name <name>]` | `.ashfox` source (`--stdin` / `--input-json` supported)                                                                                                         | PNG still image, animated GIF, or `<view>.png` directory rendered from declared `preview [name]` blocks                                                                                                                                         |
| `bake <model> <options>` | Model file and optional native sprites | Game pack with directional clips and a sprite atlas |
| `build <input> [--json] [--no-cache] [--strict] [--sdk three\|bevy] [--set <key=value>]`                                                                                                | `.ashfox` entry, `.ashfoxworkspace`, `.ashfoxworkspace.mjs`                                                                                                     | Compiled outputs declared via `outputs { ... }` or workspace configuration, `<target>.hooks.json`, and optional runtime SDK + hook schemas                                                                                                      |
| `dev <input> [--port 4173] [--no-open]`                                                                                                                                                  | `.ashfox` entry, `.ashfoxworkspace`, or `.ashfoxworkspace.mjs`                                                                                                  | Live watch server + Three.js viewer: pick any workspace entry (`?entry=package/entry`), play model clips, VFX and sound variants, SSE reload and click-to-inspect source refs; each save recompiles only changed entries, off the server thread |
| `library <command> [args] [--json]`                                                                                                                                                      | `list`, `[ns] search <query> [--domain <d>] [--kind <k>] [--limit <n>]`, `<ns> list [prefix]`, `<ns> show <module>`, `<ns> eject <module> [--to dir] [--force]` | Browse, search, inspect, or eject embedded standard-library modules (`std/*`) into `assets/module/`                                                                                                                                             |
| `install-direct --version <tag>` | Exact release tag | New private installation |
| `upgrade [--check \| --version <tag>]` | Optional comparison or exact release | Version comparison or atomic direct upgrade |
| `skills [show ashfox \| install ashfox --client <id> --scope project\|user] [--json]` | Client and scope for installation, `--replace` for upgrades | Bundled skill and client list, Markdown or local installation |
| `docs export --out <directory> [--json]` | Destination directory | Offline guides and linked files |
| `docs [topic] [--json]`                                                                                                                                                                  | Optional topic (`agent`, `grammar`, `model`, `rig`, `surface`, `animation`, `vfx`, `sprite`, `sound`, `structure`, `world`, `hooks`, `sdk`)                     | List documentation topics or print offline single-source-of-truth Markdown                                                                                                                                                                      |

`init`, `doctor`, `check`, `build`, `library`, `skills`, and `docs` support `--json` using the `ashfox-cli-result` envelope (`check`/`build` always return JSON; `library`/`skills`/`docs` default to readable text unless `--json` is passed).
`help` is human-readable; use `doctor --json` for agents to inspect the complete contract.
`render` writes binary media to stdout (or `--output <file>`, or `--output <dir>` for multiple world views) and JSON diagnostics to stderr.
There is no `export`, `clean`, or automatic game-install command.

`ashfox library std show` and `ashfox library std eject` accept either the short module name
(`model/rig/biped`) or the import specifier (`std/model/rig/biped`) returned by `list`, `search`, and `catalog`.

## Direct installation and rollback

Start with a trusted Ashfox CLI that lists `install-direct` in help. In a project with that CLI,
run `npx --no-install ashfox install-direct --version <tag>`, replacing `<tag>` with an exact
published tag such as `v2.1.0`. This creates a separate installation under `~/.ashfox-direct`.
It leaves npm packages, project files and PATH alone. Run `node ~/.ashfox-direct/ashfox.cjs --version`
(PowerShell: `node "$HOME/.ashfox-direct/ashfox.cjs" --version`). Use that launcher for the commands below.

- `upgrade --check` compares the installed version with the latest stable release on any installation. It reads only GitHub metadata.
- `upgrade` installs only a newer stable version. For npm installations, rerun the pinned npm command in the [installation guide](install.md) and commit the lockfile.
- `upgrade --version <tag>` can roll back or select a prerelease. Only compatible packages with direct upgrade support work.
- After activation, run `skills` to list clients. Update a managed copy explicitly with `skills install ashfox --client codex --scope project --replace`. Local edits are protected.

The installer requires a private home on a supported local filesystem (NTFS on Windows).
It checks the immutable GitHub release over HTTPS and verifies the compressed package against
the same release's SHA256SUMS. This provides integrity without an independent publisher signature.
The offline launcher reads one active version. Older versions remain available to running
processes. Retry a failed switch after closing programs that lock the pointer.

## First-run commands

Run `ashfox -h` for general help or `ashfox <command> -h` for command options. `ashfox init -h` writes no files. To create a project named `-h`, run `ashfox init ./-h`.

<!-- ashfox:availability -->
The stable CLI includes help, version, environment checks and offline starter creation.
<!-- ashfox:availability-end -->

```sh
npx --no-install ashfox --version
npx --no-install ashfox doctor
npx --no-install ashfox init assets
npx --no-install ashfox build assets/assets/sprites/wayfinder_dial.ashfox --json
```

Run from the repository where you installed the CLI. `init` creates a new folder
with grouped `assets/{models,sprites,sounds,structures,module}/` sources,
`.ashfoxworkspace.mjs`, the `assets.mjs` game adapter, a `.gitignore` for root `build/`,
and a `.gitattributes` that keeps sources LF from that compiler's bundled starter.
The compiler reads CRLF and CR line endings as LF before hashing and parsing, so Windows and
Unix checkouts build identical hashes. Relative imports must match the on-disk file name
case exactly on every OS.
Its parent must exist. Existing folders (even empty ones), files, and symlinks are
refused; no existing project is merged or rewritten. It does not install npm
packages or contact the network. A write failure
removes the new partial folder. `init --json` reports the directory and files.
For a folder such as `My Game`, copy the printed Build and Integration commands
with the quotes around each path.
First-run commands print readable errors to stderr; `doctor` and `init` with
`--json` use the project response envelope on stdout, including failures.

`doctor` reports the CLI/Node versions, built-in OGG readiness, and whether
Chrome can launch. Missing optional Chrome does not cause a failure exit code.
`doctor --json` returns runtime readiness plus supported commands, build
formats, sound synthesis contracts, and workspace schemas without creating project files.
An explicitly configured executable path takes precedence over discovery.

## Build one source

```sh
npx --no-install ashfox build assets/assets/sprites/wayfinder_dial.ashfox --json
```

If an ancestor `.ashfoxworkspace` or `.ashfoxworkspace.mjs` exists, its entire project is built. Selecting
one entry does not bypass project checks. Discovery stops at the nearest Git
root or filesystem root. Invalid configuration fails instead of falling back.
For a standalone source without an ancestor workspace, the CLI reads the entry, its relative import
closure, and any imported `"std/..."` standard-library modules, compiles targets declared in its `outputs { ... }` block (defaulting to
compressed `.glb` for models, `.png` for sprites, `.wav` for sounds, and both `.nbt` + `.glb` for structures),
and writes `dist/<entry-id>/build` and `dist/<entry-id>/exports` beside the entry (or at `assets/` root).
A module is not a build entry.

## Build and check a project

```sh
npx --no-install ashfox check game-assets/.ashfoxworkspace
npx --no-install ashfox build game-assets/.ashfoxworkspace --json
npx --no-install ashfox check game-assets/dist/build
```

Pass the `build.directory` (not an export directory) to `check` to verify a built bundle's receipt and hashes. Bundle JSON metadata must be canonical UTF-8 without a BOM. Malformed UTF-8 fails with `output.integrity`; valid Unicode, including an authored U+FFFD replacement character, is preserved.
Passing a workspace validates declared sources and canonical layout (`assets/{models,sprites,sounds,structures,vfx,worlds,module}/`); passing `--stdin`, `--input-json`, or a standalone `.ashfox` file runs structural inspection and quantitative quality audit (`audit`).
`check` on a workspace does not run OGG encoding or certify target delivery; run `build` to check export constraints, file collisions, and encoding.

For `check` and `render`, raw `--stdin` and JSON sources without `libraries` use no external providers. To import from std, pass `--input-json` with `{"source":"...","libraries":[{"name":"std"}]}`. Workspace aliases use the same `as` field here. Memory sources ignore nearby workspaces. A JSON `file` uses its own workspace and cannot include `libraries`.

## Read the response

Each envelope response has `format: ashfox-cli-result`, `version: 1`, `command`, `ok`,
`diagnostics`, and `result`. On failure, `result` is `null`; read each diagnostic's
`code`, `file`, `message`, optional `hint`, and optional `location`
(`{file, line, column, span}`, 1-based) of the owning source token. Human stderr prints
`file:line:col: message`. Messages never embed positions or JSON. Do not treat a partial or
empty stdout file as success.

A successful build result supplies `requestKey`, `bundleHash`, `bundlePath`,
`catalogPath`, and `exports: [{id, directory}]`. Paths are actual absolute paths
for this machine. The catalog's file paths are relative to `bundlePath`.

A successful build may still carry `severity: "warning"` diagnostics, such as export
validation findings (`cube.fully_occluded`, `format.texture_missing`) tagged with the
export target, or cue-link warnings. Without `--json` they are also printed to stderr.
A cube can trigger `cube.fully_occluded` for a cube it encloses only when all
its faces sample fully opaque texels.
Pass `--strict` to treat any warning as a quality-gate failure: the build exits with
code 3 (`cli.strict`) before publishing outputs, and each warning is reported as an error.

| Exit code | Meaning                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 0         | Success                                                                                                                         |
| 1         | Source/compiler or declared build validation failure (every domain's parse or compile error, with the source file and location) |
| 2         | Invalid arguments or configuration                                                                                              |
| 3         | I/O, encoder, internal, quality gate, target-export, or integrity failure                                                       |
| 4         | Another writer owns an output lock                                                                                              |
| 130       | Cancelled                                                                                                                       |

Use nonzero as failure; inspect diagnostics for the specific remedy. See
[Troubleshooting](troubleshooting.md) rather than retrying blindly.

## Execution limits

Exports and pack bindings have no fixed count limit.

Compilation runs in a worker with a 120-second limit and a 256 MiB V8 heap limit.
This is not a total process-memory limit. Sources are bounded to 512 files and
8 MiB; filesystem discovery is bounded to 20,000 entries. Configuration is limited
to 256 KiB. One bundle publishes at most 131,072 files, archives, `catalog.json` and `receipt.json` included. Each pack allows at most 256 MiB before archiving.
Each animated GIF render is limited to 300 frames and 100 million rendered pixels.

SIGINT or SIGTERM cancels ongoing work and preserves the previous selected build.
A final synchronous publication can already have completed when cancellation
arrives. The CLI never rolls back a completed successful publication.

## Build cache

`check` and `build` keep compiled results in `.ashfox-cache` inside the workspace. Several checkouts
can share one directory instead. Name it by an absolute path in every shell that builds:

```sh
export ASHFOX_CACHE_DIR="$HOME/.cache/ashfox"
export ASHFOX_CACHE_BUDGET_MB=4096
```

An existing checkout needs nothing else; its old `.ashfox-cache` can be deleted. A `cacheDir` passed
in code wins over `ASHFOX_CACHE_DIR`, which wins over the workspace directory. An empty variable
counts as unset. A relative path or a path through a symbolic link stops the build. `--no-cache`,
`noCache` and `ASHFOX_NO_CACHE=1` win over all of them: nothing is read, created or removed.

Entries are named by their inputs and the compiler that made them, not by the checkout, so share only
between checkouts you trust. When the directory outgrows `ASHFOX_CACHE_BUDGET_MB` (1280 by default),
the entries used longest ago go first, but never one that the running build used: a build that
needs more than the budget says so in one line and leaves the directory over it. One set of the
showcase is about 740 MB, and each different compiler version keeps its own set: allow about 8192
for ten checkouts. Only the cache's own `*.ashfox-json` and `*.ashfox-bin` files and its abandoned
temporary files are ever removed.

## Render media views

For 3D worlds, choose a camera with `--camera portrait_subject`. Repeat `--camera-set key=value` for `fov`, `focus` or `ev`. See [observation](observe.md) for camera examples.

For 3D views, use `--look <preset>` to override the lighting preset and `--quality <tier>` to override the rendering quality (`ultra`, `high`, `balanced`, or `mobile`). Each flag overrides the corresponding `preview` field for this render. Quality defaults to `high`. For example, run `ashfox render fox.ashfox --look golden_hour --quality balanced --output fox.png`.

Three.js world terrain shows edge highlights, connected borders and contact weathering on `balanced`, `high` and `ultra`. The `mobile` tier skips these effects.

`render` operates on single `.ashfox` sources (file, `--stdin`, or `--input-json`), selecting a named `preview <name> { ... }` declared in the source via `--view <name>` (defaulting to `preview default` or built-in defaults), and writing raw bytes to stdout or a new `--output <file>` with JSON errors to stderr (`{ok:false, error:{code, message, file, location, hint, diagnostics}}`). For world sources, `--view <name>` may be repeated with distinct names to render multiple views in one invocation; this requires `--output <dir>` and writes one `<view>.png` file per view (never overwriting existing files). If a selected PNG already exists, the command reports its path before rendering any view. An unknown `--view` lists the declared views with a did-you-mean suggestion.
See [Render and check one asset](observe.md) for preview block declarations, memory inputs (`--stdin`, `--input-json`), and headless Chrome options.

| Command  | Output                                                           | Error channel |
| -------- | ---------------------------------------------------------------- | ------------- |
| `render` | PNG bytes or animated GIF (`kind = gif;` in preview)             | stderr JSON   |
| `build`  | Immutable bundle + configured GLB/glTF/PNG/WAV/Minecraft outputs | stdout JSON   |

`render` rejects `--json` and asset-specific flags such as `--gif` and `--cutaway`. Omit `--output` when piping or capturing stdout bytes in code (binary stdout to a TTY is refused).

## Bake a model into sprites

In a workspace that declares the `std` library, eject `std/asset/actor/lamplighter` and register it as a model entry. Baking requires Chrome or Chromium. Ordinary sprite builds do not start a renderer.

```sh
npx --no-install ashfox bake assets/models/lamplighter.ashfox \
  --clip sweep --rate 1000000 --ticks 0,100000,200000,300000,400000,500000,600000,700000 \
  --camera 180,12 --directions 8 --scale 2 --canvas 144,112 --anchor 72,80 \
  --palette '#141024,#35244a,#603355,#99505b,#d87b56,#ffb65e,#ffdc8c,#fff6ce' --output lantern
```

Camera angles are azimuth from +Z toward +X and elevation above ground, in degrees. Direction zero uses this view. Four or eight views are evenly spaced. Scale is pixels per voxel. The anchor places the ground origin in pixels from the top left of every source canvas. The darkest ramp entry supplies the one-pixel outline. Use `--no-outline` to disable it or repeat `--sprite <file>` to include native sprites.

Ticks increase from zero. The last frame holds through the clip end. Choose a tick rate that represents every event time exactly. Window markers append `.open` and `.close` to the event name. Load `game-assets/manifest.json` from the new directory and play `lamplighter#sweep.0` for the first direction.

## Executable project configuration

`check` and `build` accept `.ashfoxworkspace.mjs`, including ancestor discovery
for source builds. This is trusted Node ESM, evaluated to the existing version-1
workspace contract. `init <new-folder>` creates canonical `assets/{models,sprites,sounds,structures,module}/` sources,
this configuration, a game adapter, a `.gitignore` for root `build/`, and a `.gitattributes`.
See the [complete convention](repository-layout.md), including evaluation limits,
output identities, and migration from existing JSON workspaces.

## Settings overrides (`--set` and `ASHFOX_*`)

`build` accepts repeatable `--set <path=value>` overrides and the registered `ASHFOX_*` settings environment variables below (validated fail-fast with exit code `2`). Each path must name a settings leaf, including nested paths such as `world.floraDensity`. If a leaf is repeated, its last value wins. Precedence is `defaults < .ashfoxworkspace settings < ASHFOX_* env < --set` (and explicit per-asset source declarations win over injected settings).

<!-- prettier-ignore -->
| Environment variable | `--set` path | Allowed values |
| --- | --- | --- |
| `ASHFOX_BLOCKS_MAX_COLORS` | `blocks.maxColors` | `integer in [2, 32]` |
| `ASHFOX_WATER_FLOW_SPEED` | `water.flowSpeed` | `number in [0, 10]` |
| `ASHFOX_WATER_CLARITY` | `water.clarity` | `number in [0, 1]` |
| `ASHFOX_WATER_WAVE_AMPLITUDE` | `water.waveAmplitude` | `number in [0, 3]` |
| `ASHFOX_WATER_REFRACTION` | `water.refraction` | `number in [0, 2]` |
| `ASHFOX_WATER_FOAM_STRENGTH` | `water.foamStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_CAUSTICS_STRENGTH` | `water.causticsStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_GOD_RAY_STRENGTH` | `water.godRayStrength` | `number in [0, 2]` |
| `ASHFOX_AUDIT_SPRITE_COLOR_LIMIT` | `audit.spriteColorLimit` | `integer in [1, 512]` |
| `ASHFOX_WORLD_FLORA_DENSITY` | `world.floraDensity` | `number in [0, 2]` |

Both endpoints of each numeric range are inclusive.

A stated `water.*` value overrides that field of every water body, and `water.flowSpeed` is a factor
on the flow of its preset; a value that is not stated keeps the preset. `world.floraDensity`
multiplies the chance of the ground plants of a pack, at most 1; it changes no count, spacing or
tree.

```sh
ASHFOX_WATER_CLARITY=0.85 npx --no-install ashfox build .ashfoxworkspace --set blocks.maxColors=8 --set world.floraDensity=0.5
```
