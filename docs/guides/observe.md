# Render and check one asset

Use the CLI as a unified asset compiler and renderer: load any `.ashfox` source (model, sprite, sound, or structure); run `check` to inspect identifiers, declared outputs/previews, and quality audit scores; iterate live with `ashfox dev` (Three.js viewer + click-to-inspect `file:line:column` source refs); render declared `preview [name]` blocks with `render [--view <name>]`; build declared targets with `build`. Standalone `check`, `render`, and `build` also resolve built-in `"std/..."` imports automatically.

To inspect a showcase example, open [Asset Studio](/assets/), select an asset and focus its Source, Specs or Use tab. Left and Right switch panels. Home and End jump to the first and last tabs.

For worlds, **Download** saves a ZIP. Extract it into the web root for Three.js, or into `assets/` for Bevy 0.20.1. Keep the `worlds/` folder intact so the manifest in the Use snippet can find its tiles, textures and other files.

## First render and check

After [installing the CLI](install.md), run these commands on a starter asset:

```sh
npx --no-install ashfox check fox.ashfox
npx --no-install ashfox render fox.ashfox --output fox.png
```

`render` writes PNG or animated GIF bytes to stdout (or `--output <file>`). `check` writes an `ashfox-cli-result` JSON envelope with source summary, declared `outputs` and `previews`, nodes/textures/animations (for models and structures), variants (for sounds), and quantitative quality `audit` metrics.
Rendering requires Chrome or Chromium; set `ASHFOX_CHROME_PATH` when it is not at a standard installation path. An explicit invalid path fails.
Compilation, checking, auditing, and `build` do not require Chrome.

The renderer applies the shared scene projection, camera presets, material rules,
and animation sampling from Ashfox’s rendering library. It starts a private headless process
with an ephemeral browser profile and removes that profile on normal cleanup.
No implicit workspace or asset folder is created by single-asset `check` or `render`.

## In-memory inputs (stdin and JSON)

For raw stdin and JSON memory graphs, LF, CRLF and CR line endings produce the same source revision, including in imported modules.

`check` and `render` can read from memory without touching disk when using `--stdin` or `--input-json`:

```sh
# Pipe a standalone .ashfox source on stdin
cat marker.ashfox | npx --no-install ashfox render --stdin --name marker.ashfox > marker.png

# Pass a multi-file source graph as JSON on stdin
# {"name":"main.ashfox","source":"...","files":{"shared.ashfox":"..."}}
cat graph.json | npx --no-install ashfox check --input-json
```

For `check` and `render`, raw `--stdin` and JSON sources without `libraries` use no external providers. To import from std, pass `--input-json` with `{"source":"...","libraries":[{"name":"std"}]}`. Workspace aliases use the same `as` field here. Memory sources ignore nearby workspaces. A JSON `file` uses its own workspace and cannot include `libraries`.

When piping memory sources with relative imports, send `--input-json` with `{ "name": "main.ashfox", "source": "...", "files": { ... } }`. Existing `--output` paths are rejected (`wx`), never overwritten.

The entry name in `--name` or JSON may include `.` segments. For example, `models/./main.ashfox` and `models/main.ashfox` identify the same entry. A JSON `files` key that names this entry is rejected as a duplicate.

Pipe source text and `--input-json` data as UTF-8. If stdin contains invalid UTF-8, `check` and `render` report `observe.arguments` and exit with status 2.

An explicitly empty input path (`check ""` or `render ""`) or output path (`--output ""`) is rejected with `observe.arguments` before reading stdin or rendering. Paths containing spaces are preserved. Omitting the input still reads piped stdin, and omitting `--output` still writes media bytes to redirected or piped stdout. For stdin sources, `--name ""` retains the default `main.ashfox` name.

Model renders accept repeated `--equip <slot>=<path-or-id>` bindings and an `equipment` map in `--input-json`. Slot keys, including `__proto__`, are preserved through file resolution and socket validation; they do not grant access to undeclared sockets. Repeating a slot in CLI flags or across JSON and CLI input is rejected. Missing equipment files and unknown sockets report errors.

## Declare `preview` views in `.ashfox`

For a 3D world preview, the exported camera and the unflagged render use the preview’s look, falling back to the world look. Both add camera compensation once. The spawn camera always uses the world look. The `--look` and `--camera-set ev=…` flags change only the requested capture and leave the exported cameras unchanged.

For a 3D world view, use `ashfox render island.ashfox --camera portrait_subject --quality high`. Repeat `--camera-set` to override individual fields, for example `--camera-set fov=52 --camera-set focus=subject --camera-set ev=-0.5`. The `ev` control sets `ev_compensation` between −126 and 127 stops. The sum of the look exposure and compensation must stay in this range. Flags override matching fields in a preview's camera block, which takes precedence over the world camera. Use `auto_center`, `subject` or `distance` for focus. Transparent perspective worlds retain foreground exposure. Each model or structure sheet angle starts with fresh focus and exposure. Top-down maps do not use a lens.

In Studio, open a world's source panel and select the default preview or a named view. Choose a preset, focus, quality or look. The camera design menu copies a named preview’s camera block into the selected preview. Copy the edited source to a local file and render it with the selected `--view`. Edits stay in the current Studio session.

For a 3D model, structure, VFX or world view, try `ashfox render fox.ashfox --look golden_hour --quality high`. Each flag overrides its matching `preview` field. If you omit both the flag and field for `look`, the render uses the asset's lighting. VFX default to `moonlit_lantern`. Renders default to `high` quality and the interactive viewer uses `balanced`. Setting `background = transparent` hides the sky while keeping its lighting.

Declare named `preview` blocks inside an asset entry and select one with `--view <name>` (defaulting to `default`).

```text
model fox {
  preview default { azimuth = 45; elevation = 20; size = (640, 360); }
  preview turnaround { sheet = turnaround; size = (1024, 1024); }
  preview wag { kind = gif; clip = "tail_wag"; duration = 1; fps = 8; }
  ...
}
```

```sh
npx --no-install ashfox render fox.ashfox --view default --output orbit.png
npx --no-install ashfox render fox.ashfox --view turnaround --output turnaround.png
npx --no-install ashfox render fox.ashfox --view wag --output wag.gif
```

Use new filenames when repeating these commands. Sound checking returns compiled variant metadata plus a quantitative `audit` report; declaring `preview inspect { sheet = inspect; }` renders a pure-CPU 800×520 4-panel sheet without Chrome, while single-variant `render` captures a peak-envelope waveform. Sprite checking returns the receipt, pixel ownership evidence, and a quantitative `audit` report; declaring `preview inspect { sheet = inspect; }` renders a pure-CPU 512×512 4-panel sheet without Chrome. Use `build` to produce playable WAV files and final PNG/GLB/NBT outputs.

Sprite checks report each reason, count, first cell coordinates and whether it blocks delivery in `audit.diagnostics`.

| Preview field                       | Accepted values and asset compatibility                                                                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                              | `still` (default PNG) or `gif` (animated GIF)                                                                                                                                                             |
| `camera`                            | `perspective`, `native`, `front`, `back`, `left`, `right`, `top`, `bottom` (model/structure)                                                                                                              |
| `sheet`                             | `turnaround` (`FRONT`, `3/4`, `SIDE`, `BACK` for model/structure) or `inspect` (pure-CPU `1x/zoom/silhouette/luma/palette` for sprites/tiles; pure-CPU `waveform/spectrogram/6-band/variants` for sounds) |
| `azimuth`, `elevation`, `zoom`      | Orbit angles (`-360..360`, `-89..89`) and zoom (`0.1..10`) (model/structure)                                                                                                                              |
| `size = (width, height)`                   | Integer `16..2048` (defaults `640x360` for model/structure/waveform)                                                                                                                                      |
| `look`                              | `sunlit_voxel`, `golden_hour`, `modern_daylight`, `moonlit_lantern`, `overcast_moody`                                                                                                                     |
| `background`                        | `environment`/`transparent`/`checker`/`light`/`dark`                                                                                                                                                      |
| `clip`, `time`                      | Clip ID/name and seconds (model)                                                                                                                                                                          |
| `mode`, `fps`, `duration`           | GIF mode (`motion`, `turntable`, `build`), `fps` (`1..30`), `duration` (`0.01..30`)                                                                                                                       |
| `wireframe`, `skeleton`, `textures` | Booleans controlling model overlays                                                                                                                                                                       |
| `texture`                           | Render one model texture atlas as PNG                                                                                                                                                                     |
| `scale`                             | Integer `1..32` nearest-neighbor scaling (sprites and texture atlases)                                                                                                                                    |
| `stage`                             | Sprite `final` or world `dawn`, `noon`, `golden_hour`, `night`                                                                                                            |
| `variant`                           | Sound variant ID (defaults to first compiled variant)                                                                                                                                                     |
| `cutaway`                           | Structure horizontal slice height Y (`1..64`)                                                                                                                                                             |
| `quality`                           | 3D views accept `ultra`, `high`, `balanced`, and `mobile`. World CPU top views reject both `look` and `quality`.                                                                                          |
| `weather`, `wetness`, `rain`        | World perspective views accept `clear`, `rain`, `snowstorm`, or `ashfall`. Wetness and rain range from 0 to 1.                                                                                            |

Top views use a CPU map and reject all three weather fields. Perspective views default to clear weather. Rain defaults to the rain preset intensity in rainy weather and zero otherwise. Wetness defaults to the rain intensity. Wet surfaces darken and become smoother. Opaque captures default to the high quality tier for screen-space reflections on smooth surfaces, including water and wet pavement. Reflections fade into sky lighting near screen edges. Transparent views retain haze but skip post-processing.

Limits are 300 frames and 100 million rendered pixels per GIF. Build replay uses fixed `640x360` and targets `10` fps. Idle motion uses GIF centisecond timing to preserve the clip duration to the format’s precision.

## Declare `outputs` and run `build`

Declare build targets inside the entry's `outputs { ... }` clause (optional; defaults are compressed GLB for models, PNG for sprites, WAV for sounds, and both `java_structure` `.nbt` and compressed `.glb` for structures):

```text
model marker {
  outputs {
    glb;
    java_block namespace = "demo" path = "props/marker";
  }
  ...
}
```

```sh
npx --no-install ashfox build marker.ashfox --json
```

Valid output formats are `glb`, `gltf`, `java_block`, `geckolib5`, and `bedrock` for models; `png` for sprites; `wav` for sounds; and `java_structure` / `glb` for structures. Model and structure builds require a passing quality audit (`settings.profile` + `score >= 75` for models; `score >= 75` for structures). Configured multi-asset game bundles and sound resource packs use [the project build pipeline](workspace.md).

Each format statement accepts an attribute such as `path` or `namespace` at most once. A duplicate diagnostic points to the repeated attribute name.

## Compare actual views

Use `render --view <name>` to write ephemeral PNGs or GIFs of the same source from distinct camera presets without altering built geometry or outputs. [Review and refine](authoring-and-review.md) explains
how to inspect views and motion when iterating on an asset.
