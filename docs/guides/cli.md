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
| `render <input> [--view <name> ...] [--camera <preset>] [--camera-set key=value] [--look <preset>] [--quality <tier>] [--output <file-or-dir>] [--stdin] [--input-json] [--name <name>]` | `.ashfox` source (`--stdin` / `--input-json` supported)                                                                                                         | PNG still image, animated GIF, or `<view>.png` directory rendered from declared `preview [name]` blocks                                                                                                                                         |
| `world host <file> [--generation <digest>] [--epoch <n>] [--bytes <n>]` | Authored world file | Prepare block edits over stdin and stdout |
| `build <input> [--json] [--no-cache] [--strict] [--sdk three\|bevy] [--set <key=value>]`                                                                                                | `.ashfox` entry, `.ashfoxworkspace`, `.ashfoxworkspace.mjs`                                                                                                     | Compiled outputs declared via `outputs { ... }` or workspace configuration, `<target>.hooks.json`, and optional runtime SDK + hook schemas                                                                                                      |
| `dev <input> [--port 4173] [--no-open]`                                                                                                                                                  | `.ashfox` entry, `.ashfoxworkspace`, or `.ashfoxworkspace.mjs`                                                                                                  | Live watch server + Three.js viewer: pick any workspace entry (`?entry=package/entry`), play model clips, VFX and sound variants, SSE reload and click-to-inspect source refs; each save recompiles only changed entries, off the server thread |
| `library <command> [args] [--json]`                                                                                                                                                      | `list`, `[ns] search <query> [--domain <d>] [--kind <k>] [--limit <n>]`, `<ns> list [prefix]`, `<ns> show <module>`, `<ns> eject <module> [--to dir] [--force]` | Browse, search, inspect, or eject embedded standard-library modules (`std/*`) into `assets/module/`                                                                                                                                             |
| `docs [topic] [--json]`                                                                                                                                                                  | Optional topic (`agent`, `grammar`, `model`, `rig`, `surface`, `animation`, `vfx`, `sprite`, `sound`, `structure`, `world`, `hooks`, `sdk`)                     | List documentation topics or print offline single-source-of-truth Markdown                                                                                                                                                                      |

`init`, `doctor`, `check`, `build`, `library`, and `docs` support `--json` using the `ashfox-cli-result` envelope (`check`/`build` always return JSON; `library`/`docs` default to readable text unless `--json` is passed).
`help` is human-readable; use `doctor --json` for agents to inspect the complete contract.
`render` writes binary media to stdout (or `--output <file>`, or `--output <dir>` for multiple world views) and JSON diagnostics to stderr.
There is no `export`, `clean`, or automatic game-install command.

`ashfox library std show` and `ashfox library std eject` accept either the short module name
(`model/rig/biped`) or the import specifier (`std/model/rig/biped`) returned by `list`, `search`, and `catalog`.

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
to 256 KiB. Each pack allows at most 8,192 files and 256 MiB before archiving.
Each animated GIF render is limited to 300 frames and 100 million rendered pixels.

SIGINT or SIGTERM cancels ongoing work and preserves the previous selected build.
A final synchronous publication can already have completed when cancellation
arrives. The CLI never rolls back a completed successful publication.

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
| `ASHFOX_BLOCKS_NOISE_STRENGTH` | `blocks.noiseStrength` | `number in [0, 1]` |
| `ASHFOX_BLOCKS_GROUND_CONTRAST_MAX` | `blocks.groundContrastMax` | `number in [0.02, 0.5]` |
| `ASHFOX_BLOCKS_NORMAL_STRENGTH` | `blocks.normalStrength` | `number in [0, 4]` |
| `ASHFOX_WATER_FLOW_SPEED` | `water.flowSpeed` | `number in [0, 10]` |
| `ASHFOX_WATER_CLARITY` | `water.clarity` | `number in [0, 1]` |
| `ASHFOX_WATER_WAVE_AMPLITUDE` | `water.waveAmplitude` | `number in [0, 3]` |
| `ASHFOX_WATER_REFRACTION` | `water.refraction` | `number in [0, 2]` |
| `ASHFOX_WATER_FOAM_STRENGTH` | `water.foamStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_CAUSTICS_STRENGTH` | `water.causticsStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_GOD_RAY_STRENGTH` | `water.godRayStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_UNDERWATER_CLARITY` | `water.underwaterClarity` | `number in [0, 1]` |
| `ASHFOX_AUDIT_SPRITE_COLOR_LIMIT` | `audit.spriteColorLimit` | `integer in [1, 512]` |
| `ASHFOX_WORLD_FLORA_DENSITY` | `world.floraDensity` | `number in [0, 2]` |

Both endpoints of each numeric range are inclusive.

A stated `water.*` value overrides that field of every water body, and `water.flowSpeed` is a factor
on the flow of its preset; a value that is not stated keeps the preset. `world.floraDensity`
multiplies the chance of the ground plants of a pack, at most 1; it changes no count, spacing or
tree.

```sh
ASHFOX_WATER_CLARITY=0.85 npx --no-install ashfox build .ashfoxworkspace --set blocks.maxColors=8 --set blocks.normalStrength=0.8 --set world.floraDensity=0.5
```

## Local block edits

Start one host for an authored world. Keep the same process for successive commands.
The compiler reads the workspace once and keeps its grids, placement sources, tile
reductions and committed patches in memory. It does not change project files or publish
sources to a game pack. Your application owns the bridge and the player’s authority checks.

```sh
npx --no-install ashfox world host assets/worlds/village.ashfox --epoch 1
```

In Node, the same operations are available directly. For example, given a loaded
Three.js world, its authority, and absolute block coordinates:

```js
const { openBlockHost } = require('@ashfox/cli');
const host = await openBlockHost(file, {
  expectedGeneration: world.revision.baseDigest,
  epoch: world.revision.generation,
});
try {
  const command = { expected: world.revision, commandId: 'cut-1',
    changes: [{ action: 'break', cell: [x, y, z], material: 'bricks' }] };
  const product = await host.prepare(command);
  const publish = await world.prepareBlocks(command, product, authority);
  const result = publish(); // Invoke once at the simulation boundary.
  if ('failure' in result) host.discard(command, 'rejected');
  else host.confirm(result);
} finally {
  host.close();
}
```

In the navigation example, call `navigation.advance(world.spatial, 0)` immediately after publishing changes, before querying routes or moving in the same fixed step. This invalidates stale routes.

Check the initial world and index digest against the player before editing.
`--generation` (`expectedGeneration`) checks the computed index digest. Set
`--epoch` (`epoch`, default 1) to the player’s session generation counter.
`--bytes` (`bytes`, default 67108864) bounds the binary product and the regional
overlay. A command needs a unique ID, the entire current revision and a nonempty
batch of distinct integer cells. A break names the current material. A place requires air.

The command writes one ready response, then one response per request, in order.
Write one UTF-8 JSON object followed by LF, up to 1 MiB before LF. Read one JSON
header of at most 16 MiB including LF, then exactly `bytes` raw bytes before reading
another header. Each header has `ok`, `state` and `bytes`, plus `error` on failure or
`product` on successful preparation. For every `completed[].bytes` and
`placements[].files[]`, read `{offset,length}` from the header. Check nonnegative
safe integers, total against budget and each range against total. Sorted nonempty
ranges must cover the block once without gaps. Slice each range into a Uint8Array
or `Vec<u8>`. Pass these bytes unchanged to the SDK through your bridge. An empty
range preserves the SDK’s reuse marker. Bevy consumers map
the camelCase fields to `BlockProduct`, stage a `BlockTransaction` and poll its receipt.

| Request | Effect |
| --- | --- |
| `{"op":"state"}` | Read `status`, committed `revision` and any `pending` command. In Node read `host.state`. |
| `{"op":"prepare","command":…}` | Stage one candidate. Sending it leaves the committed revision unchanged. |
| `{"op":"confirm","receipt":{"command":…,"revision":…}}` | Commit once on the matching successful player receipt. |
| `{"op":"discard","command":…,"reason":"rejected"}` | Drop a definite refusal. Use `cancelled` only after stopping publication. |
| `{"op":"discard","command":…,"reason":"uncertain"}` | Block further edits after possible publication. |
| `{"op":"resynchronise","receipt":{"command":…,"revision":…}}` | Resolve uncertainty using the verified player command and committed revision. |
| `{"op":"close"}` | Return final state and release the host. |

Wrong identities, stale revisions and duplicate confirmations leave state unchanged.
If an answer is lost, read state first. Fence outstanding publication and verify the
player’s committed command and ticket before resynchronising. The original revision
is valid only if publication definitely did not happen. Never repeat an uncertain edit.
If you cannot establish the outcome, or EOF, interruption or a broken pipe ends a
prepared session, treat it as uncertain. Start a fresh host and isolated player from
the same immutable base and verified player save. Use the [SDK save callbacks](sdk.md)
to prepare and confirm each logical break and place batch, then swap the restored
session. Do not replay past effects or use the save cut as the runtime epoch.

Invalid requests return an error and current state. Framing and startup failures
terminate with diagnostics on stderr. To cancel compilation, pass an AbortSignal as
the second argument of `prepare` or terminate the process. Keep stdout binary-safe.
