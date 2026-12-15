# Engine-neutral game assets

Minecraft resource packs are one delivery target. General voxel and low-poly
games use `packs[].format: game_assets`, which emits GLB models, PNG sprites,
WAV or OGG sound variants, and an engine-neutral `assets.json` runtime manifest.
A game addresses assets by configured IDs instead of guessing build paths.

The same `.ashfox` sources and named `exports` can feed several game packs and
Minecraft packs in one atomic build. This does not introduce another source
language or couple the source compiler to a particular game engine.

## Color and material setup

Author albedo in sRGB. The world grade takes linear HDR color, applies the camera
target EV (or look EV without a camera), Khronos PBR Neutral, the authored cool
and warm tints, and luminance contrast around 18% gray. Chroma is compressed
before presentation. Keep a single display transfer.

- Three.js uses the world post pass and its 65³ half-float LUT. The canvas pass
  encodes sRGB.
- In Unity 6 use linear color space, HDR, camera post-processing and a global
  URP Volume. Enable additional lights per pixel. Add Screen Space Ambient
  Occlusion on the renderer. Call `world.SetQuality("high")` and
  `world.ConfigureWorldAtmosphere(sun, skyMaterial, volume)`. The SDK binds
  ACES, Bloom, Color Adjustments, Split Toning and Vignette on the private
  profile. Remove the old WorldGrade full-screen pass to avoid double grading.
  Keep the generated shaders in the player build, including Hidden/Ashfox/PointDepth.
  Supply the GLB bytes when registering chunks and structures. The importer
  must preserve vertex order and reserve Unity UV channel 5 (TEXCOORD5)
  for raw `_LIGHT_ST` bytes. The SDK decodes tint and block light before
  interpolation. Use `world.ApplyGlbLook(bytes)` to select a GLB look.
  Call `runtime.Update(delta, camera)` each frame for wetness and shadow updates.
  The update advances atmosphere and wetness once. Avoid calling those updates again.
  For ambient VFX, enable Depth Texture and Render Graph, add one
  `AshfoxVolumeFeature` to the URP renderer and include `Ashfox/Particles` and
  `Hidden/Ashfox/Volume` in the player build. The importer reads emitters and
  presets from `worldState.life`. Use `world.SetWeather("rain")` or another
  manifest weather preset. Loaded height and shelter columns block precipitation.
  Inspect `world.GetAmbientStats(camera)` after each update for submitted particles,
  draws, weather particles and splashes. Weather counts toward the particle and
  draw limits. Mobile skips scattering, halos, soft intersections and particle lighting.
  Each world binds its point shadows to its own terrain and actor materials.
  Selected fixtures keep their cached faces when camera movement changes their
  rank. Cutout actors use the same alpha test for sun and point shadows.
- In Godot 4.3+ use Forward+ and pass a WorldEnvironment to
  `configure_world_atmosphere`. Its compositor grades resolved HDR color after
  transparency. Unity and Godot supply the display transfer at presentation.

Both native adapters extract and composite bloom in linear HDR before grading.
Keep Godot Glow and extra tone mappers disabled. Rebuild
models and SDKs together. Lit painterly surfaces vary the albedo of unprotected
ramps. Occlusion stays in ORM. Explicit PBR settings take precedence over whole
chart tokens such as `steel`. A chart named `blade` alone uses neutral defaults.
The role-depth audit looks for coherent, visible tone clusters within a role.

## Configuration

Download [the showcase project](/downloads/showcase.zip) and extract it, or inspect
`docs/showcase/.ashfoxworkspace` for a complete multi-domain showcase configuration.
Its pack declaration is:

```json
{
  "name": "voxel_game",
  "format": "game_assets",
  "directory": "dist/voxel_game",
  "archive": true,
  "audio": "wav",
  "unitsPerMeter": 1,
  "pixelsPerUnit": 16,
  "spriteFilter": "nearest",
  "assets": [
    { "id": "models.tideline_heron", "source": "tideline_heron", "path": "models/tideline_heron" },
    { "id": "sprites.wayfinder_dial", "source": "wayfinder_dial", "path": "sprites/wayfinder_dial" },
    { "id": "sounds.glass_chime", "source": "glass_chime", "path": "sounds/glass_chime" }
  ]
}
```

All fields shown are required. `source` is an export name; `id` is the runtime
asset ID; `path` is a relative directory inside the package. IDs must be unique
within the package. File/directory conflicts and duplicate emitted paths fail,
even when the bytes match. Paths cannot escape the package or occupy the reserved
`assets.json` path. Bindings accept only `glb`, `png`, and `wav` source exports.
Minecraft-specific file trees are not interpreted as generic models.

Set `audio` to a single string (`wav` or `ogg`) and `spriteFilter` to a single string
(`nearest` or `linear`). Arrays are invalid even when they contain one choice.

`audio: wav` needs no external encoder. `audio: ogg` converts bound sounds through
the built-in WebAssembly OGG Vorbis encoder with no external tools required. A pack with no sounds
never invokes audio encoding. The original WAV exports remain available separately.
The package always emits a folder; `archive: true` adds a stable ZIP containing
exactly that folder's files, with `assets.json` at the archive root.

## GLB encoding and import settings

Every model, structure, and VFX GLB uses canonical binary compression (quantized
vertex attributes and Meshopt compression) with embedded textures, meshes,
materials, skins, and animation clips in a single `.glb` file. Static scene
assets need no idle animation; geometry, texture coverage, and any authored
animation are still validated. Actor-specific Minecraft targets retain their idle
requirement.

A GLB export declaration specifies the entry and output directory:

```json
{
  "name": "tideline_heron",
  "entry": { "packageName": "models", "entryName": "tideline_heron" },
  "format": "glb",
  "directory": "dist/models"
}
```

The runtime manifest records the GLB's `requiredExtensions` (`KHR_mesh_quantization`
and `EXT_meshopt_compression`).

Every model and structure GLB is measured against its runtime performance budget
(draw calls, triangles, bytes and LOD ratios). Any GLB over budget fails the
build with a `quality.gate` error naming the exceeded metrics and suggested fixes.

GLB geometry follows the existing glTF exporter: one source `u` is encoded as
1/16 meter. The model's `coordinateSystem: gltf2` describes the encoded basis.
Let the receiving engine's GLB importer handle its axis/handedness conversion.
`unitsPerMeter` is an import hint for the game, not an extra baked transform; apply
it once if your importer does not already handle that conversion.
For example, use 1 for one engine unit per meter or 100 for centimeter-based units.

Sprite metadata carries pixel dimensions, `pixelsPerUnit`, and `filter`.
At 16 pixels per unit, a 16-pixel sprite is one game unit wide. `nearest` preserves
hard pixel edges; `linear` requests interpolation. These settings are hints for
the sprite/texture importer. They do not rewrite GLB material samplers or silently
configure an engine project.

## Runtime manifest

The returned pack destination contains:

```text
game-assets/
  assets.json
  models/tideline_heron/tideline_heron.glb
  sprites/wayfinder_dial/wayfinder_dial.png
  sounds/glass_chime/<variant>.wav
voxel_game.zip
```

`assets.json` has `format: ashfox-game-assets`, `version: 1`, and `assets` ordered
by ID. Every file path is relative to the folder containing that manifest.
When a pack bundles two or more GLB assets, identical embedded PNG textures are
deduplicated by SHA-256 content hash into `textures/<hash12>.png` (recorded in
`sharedTextures` in `assets.json`), and each GLB references the shared PNG via
relative URI with orphaned image bytes stripped from its binary chunk. Single-GLB
packs keep textures embedded inside the GLB for standalone drop-in use.
There are no absolute paths, compiler receipts or Minecraft registration files
inside the game folder. Build receipts remain in the canonical build bundle.

| Asset kind  | Runtime fields                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`     | `model` file path, glTF coordinate convention, `unitsPerMeter`, required extensions, clip names and durations, fitted physics `colliders` (`capsule` / `box` + root `aabb`), and optional `crowd` (`settings { crowd = true; }` `.bat.bin`/`.bat.json` paths + clip row metadata)                                                                                                                                     |
| `structure` | `model` file path, `meta` (`.structure.json`), `unitsPerBlock`, required extensions, `size`, zone/light/interactable counts                                                                                                                                                                                                                                                                                           |
| `sprite`    | `image` file path, width, height, pixels per unit, filter and, for `ui_9slice` sprites, `nineSlice` margins (`left`, `right`, `top`, `bottom` in texels)                                                                                                                                                                                                                                                              |
| `sound`     | codec and named variants with file paths, `frames`, `durationSeconds`, `sampleRate`, `channels`, `playback`, gapless OGG loop bounds (`loopStartSample`, `loopEndSample`), and `stream` (loops and variants of 6 s or longer stream; short one-shots preload into memory). In a `wav` pack built with a Vorbis encoder available, streamed variants are transcoded to `.ogg` and carry a variant-level `codec: "ogg"` |
| `vfx`       | `model` file path, `vfxSpec` (`.vfx.json`), required extensions, `loop` (`once` or `loop`) and `durationSeconds` copied from the compiled spec, so runtimes retire `once` effects at their end and keep `loop` effects until stopped                                                                                                                                                                                  |
| `world`     | `meta` (`.world.json`), `size`, `chunkSize` and `chunkCount`; the horizon, canopy and chunk sidecars ship beside it at the relative paths the `.world.json` names                                                                                                                                                                                                                                                     |

### Sprite atlas

When a pack holds two or more sprites and `packAtlases` is not `false`, the pack also
writes `sprites/atlas.png` and `sprites/atlas.json`, recorded as `spriteAtlas` in
`assets.json`. An unreadable sprite PNG or 9-slice margins that do not fit fail
the build. When the sprites do not fit one 2048 x 2048 atlas, the pack writes no
atlas; each sprite record still carries its own image and `nineSlice`.
`atlas.json` has `format: ashfox-sprite-atlas`, `version: 1`, `uvOrigin: top-left`,
`image`, `width`, `height`, `padding` and `sprites` keyed by ID. Each sprite has a
pixel `frame` (`x`, `y`, `w`, `h`), a `uv` rectangle `[u0, v0, u1, v1]`, and
`nineSlice` when the sprite declares one. Both `frame` and `uv` are measured from
the top-left texel with V growing downward. Engines with a bottom-left texture
origin (three.js with `flipY`, Unity) use `1 - v`; the generated SDKs do this
conversion. Every frame is surrounded by `padding` texels copied from its edge, and
fully transparent texels carry the nearest visible colour, so linear filtering
does not darken sprite edges.

A structure's `.structure.json` `colliders` are the structure's collision: local
axis-aligned boxes in blocks (x and z centred on the footprint, y up from the pad),
derived per block shape. Stairs are stepped treads no taller than `0.5` block per
step, slabs are half blocks, fences and walls stand `1.5` blocks tall, and doors,
ladders, carpets, torches, lanterns, pots and vines have no collider. A runtime
places them with the placement transform (translate to the pad, then rotate about
Y by the placement facing) and reads `navigation` for entry cells and floor
levels. Do not
replace them with one footprint box: that seals doors and interiors.

## Runtime budgets and LOD tiers

Exported GLB assets target strict runtime budgets across draw calls, triangles,
file size, and 3-tier LOD (`*_LOD0`, `*_LOD1`, `*_LOD2` with `ashfoxTier`/`ashfoxLod`):

| Asset tier  | Draw calls              | Triangles (LOD0) | GLB size    | LOD1 triangle ratio | LOD2 draw calls |
| ----------- | ----------------------- | ---------------- | ----------- | ------------------- | --------------- |
| `creature`  | `<= 4` (`<= 3` skinned) | `<= 1,500`       | `<= 320 KB` | `<= 55%`            | `1`             |
| `prop`      | `<= 4` (`<= 2` skinned) | `<= 2,000`       | `<= 192 KB` | `<= 65%`            | `1`             |
| `structure` | `<= 18`                 | `<= 55,000`      | `<= 6 MB`   | `<= 25%`            | `1`             |

Every entry also has `id` and `files` with exact byte lengths and SHA-256 hashes.
Sound duration is derived from the authoritative delivered `frames` count at
48,000 Hz. Readers require `round(durationSeconds * sampleRate) == frames`
(positive half-frame ties round up) and expose `frames / sampleRate`, not the
parsed decimal value. For OGG, decoding may add or remove a small encoder-padding
interval, checked by the encoding adapter.

A web game can resolve the file to hand to its own GLB loader as follows:

```js
const manifestUrl = new URL('./game-assets/assets.json', document.baseURI);
const response = await fetch(manifestUrl);
if (!response.ok) throw new Error(`Asset manifest: HTTP ${response.status}`);
const manifest = await response.json();
if (manifest.format !== 'ashfox-game-assets' || manifest.version !== 1) {
  throw new Error('Unsupported asset manifest');
}
const tideline_heron = manifest.assets.find(asset => asset.id === 'models.tideline_heron');
if (!tideline_heron || tideline_heron.kind !== 'model') throw new Error('Missing tideline_heron model');
const glbUrl = new URL(tideline_heron.model, manifestUrl);
// Pass glbUrl to your engine's GLB importer; use tideline_heron.clips for animation names.
```

For a complete loader that displays models, plays animation, shows an item and
plays sound, follow [the web-game example](web-game.md).

## Verification and boundaries

```sh
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox check dist/build
```

Use the returned pack directory, or unpack its ZIP into your game’s asset
folder. Read `assets.json`, resolve IDs, and configure your importer using the
metadata above. Verify the canonical build before copying; keep the selected
bundle fixed for the entire game build. See [automation](automation.md).

The package contains render/audio assets and import metadata. It does not generate
voxel chunk storage, terrain meshing, collision bodies, gameplay definitions,
engine prefabs/scenes, or an engine-specific runtime loader. A receiving engine
still needs its supported GLB/PNG/audio import path. Rendering in a particular
engine has not been certified by the format tests.
