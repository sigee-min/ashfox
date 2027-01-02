# Ashfox DSL reference

The Ashfox DSL is the source format for models, pixel sprites, sounds, VFX, structures, and worlds.
This reference describes the unified `ashfox 1` language. Save source as UTF-8
`.ashfox` files. Generated GLB, PNG, WAV, NBT, and JSON files are outputs; edit
and version the source to change the asset.

On narrow screens, scroll wide reference tables horizontally to read the remaining columns. With a keyboard, focus the table’s scroll area and use the Left and Right arrows.

## Emission

A block or surface can declare `emissive = { kind = lantern; intensity = 1.2; color = (1, 0.6308, 0.2159); radius = 8m; };`.
The optional `emission.kind` selects fixture behaviour. Changing the linear RGB colour leaves that behaviour unchanged. Omit `kind` for plain light without flicker, chimney smoke or hanging behaviour. A block's own emission takes precedence over its surface.

## Placement fields

| Field | Meaning | Example |
| --- | --- | --- |
| `at` | Anchor position, such as a rectangle's starting corner or a circle's center | `at = (4px, 8px);` |
| `size` | Full extent in axis order | `size = (4u, 6u, 2u);` |
| `from`, `to` | Opposing corners or endpoints | `from = (1px, 1px); to = (9px, 3px);` |
| `rotate` | Rotation in degrees | `rotate = (0deg, 90deg, 0deg);` |
| `facing` | Cardinal direction | `facing = east;` |
| `offset` | Relative shift from the anchor | `offset = (1u, 0u, 0u);` |

Use `time` for VFX intervals and `x_axis`, `y_axis`, `z_axis` for frame basis directions.
A single measurement keeps its specific name, such as a zone's `walk_width` or a cylinder's `height`.

## Find a specification

| Reference                               | Contents                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Values and expressions](values.md)     | Lexical rules, closed types, operators, functions and design checks                            |
| [Model syntax](model.md)                | Geometry, rig, skeleton, motion, assembly and a complete animated model                        |
| [Components and sockets](components.md) | Parameters, nominal ports, concrete bindings and attachment rules                              |
| [Model textures](textures.md)           | Surface contracts, atlas charts, palettes, stamps and pixel coordinates                        |
| [Sprite syntax](sprites.md)             | Native sprite records, reusable shapes, materials, layers and validation                       |
| [Sound effects](effects.md)            | Motion, contact and material response in one procedural sound                                  |
| [Sound syntax](sounds.md)               | Literal records, source variants, field ranges and synthesis behavior                          |
| [VFX syntax](vfx.md)                    | Geometric VFX primitives, procedural textures, live erosion and particle emitters           |
| [Structure syntax](structures.md)       | Minecraft `.nbt` & glTF 2.0 GLB buildings, palettes, prefabs, roofs and cutaway views          |
| [World syntax](worlds.md)               | Terrain, zones, paths, plazas, placed structures, props, actors and packs                      |
| [Hooks and schemas](hooks.md)           | Modular `schema`, `anchor`, `volume`, `cue`, `meta`, `zone`, `.hooks.json` and engine bindings |

For projects with multiple assets, see [workspace configuration](../guides/workspace.md).
It is a separate JSON contract, not a wrapper required around every source file.
Reuse built-in standard-library modules via `import "std/..."` (browse with `ashfox library std list`), or query offline syntax pages with `ashfox docs <topic>`.
For complete creation walkthroughs, see [models](../guides/models.md),
[sprites](../guides/sprites.md), [vfx](../guides/vfx.md) and [sounds](../guides/sounds.md).

## Source shapes

Every file starts with the header `ashfox 1` and contains one outer unit.
The header identifies the unified language version across all six asset kinds
(`model`, `sprite`, `sound`, `vfx`, `structure`, `world`).

| Outer unit                            | Meaning                      | Allowed content                                                                                                                          |
| ------------------------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `model Name { … }`                    | Model entry                  | Imports, designs, contracts, skeletons, surfaces, components, motions and assembly (`settings`, `skeleton`, `motions`, `use`, `connect`) |
| `module Name { … }`                   | Reusable model declarations  | Imports and exported/private model declarations                                                                                          |
| `sprite name { … }`                   | One pixel sprite             | Imports, reusable sprite declarations, profile, canvas, palette and layers                                                               |
| `module name { … }` used by a sprite  | Reusable sprite declarations | Imports and exported masks, materials and stamps                                                                                         |
| `vfx name { … }`                      | One stylized VFX effect      | Imports, duration, fps, loop, palette, geometric `element`s and `voxel_burst` `emitter`s                                                 |
| `sound name { … }`                    | One sound effect             | Audio properties, space, voices, sequences, variants, loop and mastering settings                                                        |
| `structure id { … }`                  | One Minecraft / GLB building | Block-state palette, custom `.ashfox` props, prefabs, roofs, cutaway & interior ops                                                      |
| `module id { … }` used by a structure | Reusable building interiors  | Optional palette and `export prefab` interior modules                                                                                    |
| `world name { … }`                    | One voxel world              | Pack imports, seed, block size, terrain, zones, paths, plazas, placements and previews                                                   |
| `module id { … }` used by a world     | A pack                       | Imports and named terrain, surface, structure, prop, actor, look and audio exports                                                       |

A model entry's `model Name { … }` block holds declarations alongside the top-level
assembly (`settings`, `skeleton`, `motions`, `use`, `connect`). Sprites, sounds, and structures
likewise place their properties directly inside their outer unit. Shared `module` declarations
follow their domain context; importing a module does not convert it into another asset kind.

## Domain syntax summary

| Feature                      | Models                                                         | Sprites                                                     | Sounds                                                                                              | Structures                                           |
| ---------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Compile-time iteration       | Static `for i in a..b` + `${i}`                                | Static `for i in a..b` + `${i}`                             | `variants`                                                                                          | Static `for i in a..b` + `${i}`                      |
| Arithmetic and typed designs | Supported                                                      | Not supported                                               | Not supported                                                                                       | Integer/block `params` math                          |
| Numeric spelling             | Exact decimals with `u`, `px`, `deg`, `s`, or `%`/plain ratios | `px` coordinates/sizes/radii/axes and unitless/`%` controls | Typed `s`, `ms`, `hz`, `khz`, `db`, `lufs`, `cents`, `st`, `%`, ranges `a..b`, transitions `a -> b` | `b` block coords/sizes, `%` or decimal rates/weights |
| Collections                  | Typed tuples/vectors `(a, b, c)`                               | Lists `[a, b]` and `{ k = v; }` blocks                      | `{ k = v; }` blocks and point lists                                                                 | `{ k = v; }` blocks and target lists                 |
| Imports                      | Explicit aliases and exported declarations                     | Relative imports of sprite declarations                     | Modular `sound` / `module` declarations                                                             | Relative/package imports for models and prefabs      |
| Comments                     | `//` and `/* … */`                                             | `//` and `/* … */`                                          | `//` and `/* … */`                                                                                  | `//` and `/* … */`                                   |

Do not copy model expressions into sprite, sound, or structure properties. For example,
model `duration = 1s;` and sound `duration = 1s;` both write seconds, while structure
`size = (9b, 13b, 9b);` uses block units (`b`).
The language supports parameterized `component` modules (`param name : type = default;`), deterministic compile-time `for i in start..end` unrolling with `${i}` identifier interpolation (capped at `128` iterations per loop and nesting depth `3`), and `variant name { ... }` model matrices; it has no runtime loops, recursion, or automatic attachment inference. Reuse components, modules, and explicit imports.

## Compile and diagnose

```sh
npx --no-install ashfox check sample.ashfox --json
npx --no-install ashfox build sample.ashfox --json
```

A standalone entry compiles its explicit import closure. In an ancestor
workspace, the configuration controls selection and output paths. Find output
directories in the build response rather than guessing filenames.

| Failure                           | What to inspect                                                           |
| --------------------------------- | ------------------------------------------------------------------------- |
| Syntax error                      | Header, enclosing unit, braces, property spelling and semicolons          |
| Unknown or private name           | Import alias, declaration export and exact name                           |
| Type or unit mismatch             | Expected field type and every operand's suffix                            |
| Chart mismatch or off-grid pixels | Geometry dimensions, chart net, atlas placement and stamp bounds          |
| Rig or socket mismatch            | Nominal contract identity, complete binds and explicit connections        |
| Named design check failed         | The authored relationship; checks do not repair geometry                  |
| Unused code or mixed modules      | Remove dead imports, declarations, or stamps; split multi-concern modules |

Diagnostics include source locations or field pointers. Fix the earliest source
error before interpreting downstream errors. A successful compile validates the
contract; use captures and playback to judge appearance and motion.

Code blocks marked `ashfox` in this reference are complete executable files.
Blocks marked `text` are fragments or grammar sketches whose surrounding
contracts must be supplied. The documentation tests compile, build and verify
complete examples. See [troubleshooting](../guides/troubleshooting.md) for CLI failures.

## Typed design fields

Start with `ashfox docs schema --card <kind>`. Use `ashfox docs schema --json`
to list units and registered declarations. For a complete module example,
run `ashfox docs schema ambience_preset --json`. In JavaScript, import
`describeLanguage` from `@ashfox/cli` to read the full version 1 registry.
The type column includes units, bounds, choices and record references.

Structures and worlds load the built-in `block` records through `std/world/surface/structure`.
Run `ashfox library std list structure/block` to find the modules that export them.

<!-- ashfox:schema:start -->

### `ambience_layer`

Spatial sound

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `sound` | `{"kind":"ref","target":"export"}` | false | — | Imported voice. |
| `gain` | `{"kind":"number","unit":"none","min":5e-324,"max":1}` | false | — | Linear gain. |
| `radius` | `{"kind":"vec2","unit":"none"}` | false | — | Inner and outer radii in metres. |
| `stages` | `{"kind":"list","of":{"kind":"tag"},"minItems":1,"maxItems":256}` | true | — | Active time stages. |
| `weather` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Rain and wind coupling. |
| `interval` | `{"kind":"vec2","unit":"second"}` | true | — | Minimum and maximum delays. Omit to loop. |

### `ambience_preset`

Layer mix

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"ambience_layer"},"maxItems":64}` | false | — | Ordered sound layers. |

### `ambience_query`

Weather tags

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `all` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require every tag. |
| `any` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require at least one listed tag. |
| `none` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Exclude these tags. |

### `ambience_rule`

Preset trigger

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `when` | `{"kind":"record","schema":"ambience_when"}` | false | — | Weather that plays the preset. |
| `preset` | `{"kind":"asset"}` | false | — | Local or qualified ambience preset. |

### `ambience_rules`

Rule priority

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `rules` | `{"kind":"list","of":{"kind":"asset"},"maxItems":256}` | false | — | Rules applied in declaration order. |

### `ambience_when`

Weather filter

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `weather` | `{"kind":"record","schema":"ambience_query"}` | false | — | Weather profile tags. |

### `ambient_effect`

Timed particles

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `initial_speed` | `{"kind":"number","unit":"none"}` | true | `0` | Initial vertical velocity in metres per second. |
| `spread` | `{"kind":"number","unit":"none","min":0}` | true | `0` | Horizontal spread speed. |
| `condition` | `{"kind":"tag"}` | true | — | Weather condition for local emitters. |
| `height` | `{"kind":"number","unit":"none","min":0}` | false | — | Height of the emission band in metres. |
| `surface` | `{"kind":"bool"}` | true | `false` | Emit at the terrain surface. |
| `spawn_rate` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Particles per second. |
| `lifetime` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Particle lifetime in seconds. |
| `size_start` | `{"kind":"number","unit":"none","min":0}` | false | — | Initial size. |
| `size_end` | `{"kind":"number","unit":"none","min":0}` | false | — | Final size. |
| `color_start` | `{"kind":"color"}` | false | — | Initial colour. |
| `color_end` | `{"kind":"color"}` | false | — | Final colour. |
| `alpha_start` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Initial opacity. |
| `alpha_end` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Final opacity. |
| `blend` | `{"kind":"enum","values":["additive","alpha"]}` | false | — | Blend mode. |
| `buoyancy` | `{"kind":"number","unit":"none"}` | false | — | Vertical acceleration. |
| `drag` | `{"kind":"number","unit":"none","min":0}` | false | — | Drag. |
| `wind_coupling` | `{"kind":"number","unit":"none","min":0}` | false | — | Wind response. |
| `curl_strength` | `{"kind":"number","unit":"none","min":0}` | false | — | Turbulence. |
| `lit` | `{"kind":"bool"}` | false | — | Receive scene lighting. |
| `emissive_gain` | `{"kind":"number","unit":"none","min":0}` | false | — | Emissive gain. |
| `soft_fade` | `{"kind":"number","unit":"none","min":0}` | false | — | Soft depth range. |
| `stages` | `{"kind":"list","of":{"kind":"tag"},"minItems":1,"maxItems":256}` | true | — | Active time stages. |
| `sprite` | `{"kind":"enum","values":["puff","voxel_cube","cross_card","shard"]}` | false | — | Particle shape. |
| `requires_radius` | `{"kind":"bool"}` | true | `false` | Use a point source with a radius. |
| `attach_light` | `{"kind":"bool"}` | true | `false` | Use the light at the attachment. |

### `animal`

Animal

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Animated model. |
| `dwell` | `{"kind":"number","integer":true,"unit":"none","min":1,"max":256}` | true | — | Feeding time in seconds for a ground animal. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":50}` | false | — | Metres per second. |
| `daylight` | `{"kind":"bool"}` | true | — | Hide a ground animal at night. |
| `flight_clearance` | `{"kind":"expression"}` | true | — | Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m. |

### `arrangement`

Grouped assets

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `anchor` | `{"kind":"record","schema":"arrangement_anchor"}` | false | — | Central asset. |
| `items` | `{"kind":"list","of":{"kind":"record","schema":"arrangement_item"},"maxItems":64}` | false | — | Relative placements. |

### `arrangement_anchor`

Center furniture

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |

### `arrangement_item`

Relative placement

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |
| `count` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive count range. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Placements per interior square block. |
| `at` | `{"kind":"enum","values":["around","on_top","beside","under","along_wall","above","in_opening"]}` | false | — | Relative placement. |
| `facing` | `{"kind":"enum","values":["anchor","outward","parallel"]}` | true | — | Orientation for around or beside placements. |

### `asset_query`

Match imported assets.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `all` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require every tag. |
| `any` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Require at least one listed tag. |
| `none` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Exclude these tags. |

### `asset_ref`

Imported asset

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"ref","target":"import"}` | false | — | Local import alias for the asset source. |

### `asset_traits`

Placement facts declared on a model or structure.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open selection tags. |
| `contact` | `{"kind":"tag"}` | true | — | Contact material of the placed model. |
| `face` | `{"kind":"bool"}` | true | — | Require visible eyes on a model even for a non-creature profile. |
| `exhaust` | `{"kind":"bool"}` | true | — | A source that needs open air or a whole chimney above it. |
| `mount` | `{"kind":"enum","values":["ground","wall","ceiling","surface","span"]}` | true | `"ground"` | Attachment constraint. |
| `collision` | `{"kind":"enum","values":["solid","walkable","flat","overhang","none"]}` | true | `"solid"` | Placement collision class. |
| `access` | `{"kind":"list","of":{"kind":"enum","values":["north","south","east","west"]},"maxItems":4}` | true | `[]` | Sides to keep reachable. |
| `clearance` | `{"kind":"number","unit":"metre","min":0}` | true | `0` | Free space in metres. |
| `join` | `{"kind":"enum","values":["none","run","corner"]}` | true | `"none"` | Permitted joining mode. |
| `activities` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open activity tags. |

### `at`

One asset at a fixed world position before procedural fill.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"ref","target":"export"}` | false | — | Asset to place once. |
| `position` | `{"kind":"vec3","unit":"block"}` | false | — | Signed world position (x, y, z) in blocks or metres. Grid fixtures address whole cells. |
| `facing` | `{"kind":"enum","values":["south","east","north","west"]}` | false | — | World direction of the front. |
| `mount` | `{"kind":"enum","values":["floor","floating"]}` | true | — | Require support below, or explicitly float. |

### `audio_rule`

rule name { } in an export audio.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"ref","target":"export"}` | false | — | A design : ambience_preset. |
| `near_water` | `{"kind":"number","unit":"metre","min":0,"max":256}` | true | — | Only within this distance of water. |
| `above` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | — | Only at this height above sea level or higher. |
| `below` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | — | Only lower than this height above sea level. |
| `stages` | `{"kind":"list","of":{"kind":"tag"},"maxItems":256}` | true | — | Only at these times of day. |
| `space` | `{"kind":"enum","values":["inside","outside"]}` | true | — | Only inside buildings, or only outside them. |

### `band`

band name { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `offset` | `{"kind":"number","integer":true,"unit":"block","min":-32,"max":32}` | false | — | Centre of the band from the centre line; positive is +z where the street runs +x. |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | false | — | Width of the band. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the band. |

### `block`

Surface and Java ID

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `palette_key` | `{"kind":"tag"}` | true | — | Source palette identifier when different from the design name. |
| `form` | `{"kind":"enum","values":["full","stair","slab","fence","wall","pane","door","trapdoor","post","panel","sheet","foliage","boxes"]}` | false | — | Geometry mechanism. |
| `surface` | `{"kind":"tag"}` | false | — | Default surface. |
| `top` | `{"kind":"tag"}` | true | — | Upper surface. |
| `bottom` | `{"kind":"tag"}` | true | — | Lower surface. |
| `front` | `{"kind":"tag"}` | true | — | Facing surface. |
| `lit_front` | `{"kind":"tag"}` | true | — | Lit front surface. |
| `panel` | `{"kind":"tag"}` | true | — | Door panel. |
| `window` | `{"kind":"tag"}` | true | — | Door inset. |
| `handle` | `{"kind":"tag"}` | true | — | Door handle. |
| `trim` | `{"kind":"tag"}` | true | — | Door frame. |
| `corbel` | `{"kind":"tag"}` | true | — | Stair used for corbels and arches. |
| `backing` | `{"kind":"tag"}` | true | — | Full block supporting a stair. |
| `boxes` | `{"kind":"list","of":{"kind":"record","schema":"block_box"},"maxItems":64}` | true | `[]` | Ordered local prisms. |
| `alternate_boxes` | `{"kind":"list","of":{"kind":"record","schema":"block_box"},"maxItems":64}` | true | `[]` | Ordered local prisms. |
| `alternate` | `{"kind":"enum","values":["hanging","head"]}` | true | — | State selecting alternate prisms. |
| `layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | true | `"opaque"` | Render pass. |
| `emissive` | `{"kind":"record","schema":"emission"}` | true | — | Light emitted in place of the surface emission. |
| `interact` | `{"kind":"enum","values":["door","chest","furnace","repair","sleep","workstation"]}` | true | — | Interaction. |
| `pillar` | `{"kind":"bool"}` | true | `false` | Orient end faces along the state axis. |
| `walkable` | `{"kind":"bool"}` | true | — | Supports standing. |
| `passable` | `{"kind":"bool"}` | true | `false` | Allows passage. |
| `climbable` | `{"kind":"bool"}` | true | `false` | Allows vertical traversal. |
| `defaults` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Placement roles supplied by this block. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Classification tags. |
| `keys` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | State properties inherited across substitutions. |
| `minecraft` | `{"kind":"string"}` | true | — | Java Edition registry path. |

### `block_box`

Box in 1/16 blocks

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | `{"kind":"vec3","unit":"none"}` | false | — | Minimum corner. |
| `to` | `{"kind":"vec3","unit":"none"}` | false | — | Maximum corner. |
| `surface` | `{"kind":"tag"}` | true | — | Surface override. |
| `trim` | `{"kind":"bool"}` | true | `false` | Use the surrounding trim surface. |
| `role` | `{"kind":"enum","values":["top","bottom","side","front"]}` | true | — | Face material override. |
| `layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | true | — | Render pass. |
| `exclude` | `{"kind":"bool"}` | true | `false` | Exclude this box from its own point light shadow. |
| `skip_mask` | `{"kind":"number","unit":"none","integer":true,"min":0,"max":63}` | true | `0` | Hidden faces. |

### `camera`

camera { } in a preview: at most one, not with camera = top.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"tag"}` | true | — | A camera preset by its name, such as natural_eye. |
| `fov` | `{"kind":"number","unit":"plain"}` | true | — | Field of view in degrees, 15 to 110. |
| `focus` | `{"kind":"enum","values":["auto_center","subject","distance"]}` | true | — | What the lens focuses on. |
| `distance` | `{"kind":"number","unit":"plain"}` | true | — | Focus distance. |
| `ev_compensation` | `{"kind":"number","unit":"plain"}` | true | — | Exposure in stops above or below the look. |

### `camera_preset`

View

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `fov` | `{"kind":"number","unit":"ratio"}` | false | — | Fov. |
| `focus` | `{"kind":"enum","values":["auto_center","subject","distance"]}` | false | — | Focus. |
| `distance` | `{"kind":"number","unit":"ratio"}` | false | — | Distance. |
| `ev_compensation` | `{"kind":"number","unit":"ratio"}` | false | — | Ev compensation. |

### `climate_profile`

Weather climate

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `label` | `{"kind":"tag"}` | false | — | Climate name that weather presets list. |

### `contact_profile`

Block contact

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `boundary` | `{"kind":"enum","values":["solid","transmitting","porous"]}` | false | — | How an adjacent block treats this boundary. |

### `cover`

Ordered surface rule in a terrain or terrain_source.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `preset` | `{"kind":"ref","target":"export"}` | false | — | Use only this terrain family on the exposed face. |
| `elevation` | `{"kind":"vec2","unit":"metre","min":-262144,"max":262144}` | true | — | Dry top face above sea level, inclusive start and exclusive end. |
| `water_depth` | `{"kind":"vec2","unit":"metre","min":0,"max":262144}` | true | — | Wet bed below local water, inclusive start and exclusive end. |
| `boundary` | `{"kind":"enum","values":["polygon","spline"]}` | true | — | Clockwise world outline in metres. When written, needs boundary_x and boundary_z. |
| `boundary_x` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":-262144,"max":262144},"maxItems":9007199254740991}` | true | — | World X controls. When written, needs boundary. |
| `boundary_z` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":-262144,"max":262144},"maxItems":9007199254740991}` | true | — | World Z controls. When written, needs boundary. |
| `exclude_x` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":-262144,"max":262144},"maxItems":9007199254740991}` | true | — | World X controls of an excluded outline. When written, needs boundary and exclude_z. |
| `exclude_z` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":-262144,"max":262144},"maxItems":9007199254740991}` | true | — | World Z controls of an excluded outline. When written, needs boundary and exclude_x. |
| `fade` | `{"kind":"number","unit":"metre","min":0,"max":262144}` | true | — | Inward patch transition on every edge in metres. |
| `patch` | `{"kind":"number","unit":"block","min":0,"max":65536}` | true | — | Width of seeded patches in whole blocks. When written, needs fade. |

### `crossed_base`

Cutout cards rooted in one voxel

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface supplying the material family. |
| `cards` | `{"kind":"enum","values":["pair","tuft"]}` | true | `"tuft"` | A tuft leans four cards apart across the block. A pair crosses two narrower upright ones. |
| `size` | `{"kind":"number","unit":"texel","min":128,"max":128,"integer":true}` | false | — | Texture side. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"minItems":1,"maxItems":16}` | false | — | Pigments from shadow to highlight. |
| `strokes` | `{"kind":"list","of":{"kind":"record","schema":"paint_stroke"},"minItems":1,"maxItems":512}` | false | — | Silhouette painted in order. |

### `crossed_block`

Walk-through, wind-blown voxel block

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"ref","target":"export"}` | false | — | Imported crossed_base design. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"minItems":1,"maxItems":16}` | true | — | Replace the inherited pigments. |
| `strokes` | `{"kind":"list","of":{"kind":"record","schema":"paint_stroke"},"minItems":1,"maxItems":512}` | true | — | Replace the inherited silhouette. |
| `petals` | `{"kind":"number","unit":"none","min":1,"max":16,"integer":true}` | true | `16` | Inks from this ramp index are petals and keep their authored colour. |

### `decoration`

decoration { } in an export surface: small detail.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"ref","target":"export"}` | false | — | A crossed block or a model prop: small detail on one cell that blocks nothing. Large, solid or moving things go through populate. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | false | — | Share of the free cells of the surface that carry one. |

### `district`

Instance in a domain terrain or district. Expand volumes here in written order.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"ref","target":"export"}` | false | — | District export in an imported module. |
| `origin` | `{"kind":"vec3","unit":"block"}` | false | — | Origin in the containing frame, in blocks or metres. |
| `turn` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":3}` | false | — | Quarter turns from south towards east. |

### `emission`

Physical linear emission

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `kind` | `{"kind":"enum","values":["lantern","torch","hearth","soul_lantern","emissive_prop"]}` | true | — | Fixture behaviour. Omit for a steady light without fixture effects. |
| `intensity` | `{"kind":"number","unit":"none","min":0}` | false | — | Emission intensity in linear scene units. |
| `color` | `{"kind":"vec3","unit":"none","min":0}` | false | — | Linear nonnegative RGB emission colour. |
| `radius` | `{"kind":"number","unit":"metre","min":0}` | false | — | Emission radius in metres. |

### `end`

end { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `square` | `{"kind":"ref","target":"export"}` | false | — | Square in which the street ends. |
| `size` | `{"kind":"vec2","unit":"block","min":1,"max":256}` | false | — | Width and depth of the square. |

### `export_actor`

export actor name = "./bird.ashfox"; or export design name : resident|vehicle|animal { model = import alias; ... }. Moving thing for populate.use; a design adds behaviour, and flight_clearance = 4b; (b or m) makes it fly.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_audio`

export audio name { rule name { preset = alias.name; near_water = 12m; } }. Ambient sound for world audio: every rule whose facts all hold plays.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_curve`

Share of street frontage that is built on by distance, for zone.density.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `distance` | `{"kind":"list","of":{"kind":"number","unit":"block","min":0,"max":65536},"maxItems":9007199254740991}` | false | — | Distances along the streets from their centre, rising from the first. |
| `cover` | `{"kind":"list","of":{"kind":"number","unit":"plain","min":0,"max":1},"maxItems":9007199254740991}` | false | — | Share of the frontage built on at each distance, above 0 up to 1. |
| `between` | `{"kind":"enum","values":["linear","step"]}` | false | — | How the cover runs from one distance to the next. |

### `export_district`

export district name { ... }. A local set of zones (on = terrain), paths, plazas, placements, populations, volumes and nested districts.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_edge`

What stands along a street: slots, spacing, clearance and props.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `at` | `{"kind":"list","of":{"kind":"enum","values":["drop","stair","terrace","verge","curb","stair_foot","wall_foot","corner","lot"]},"maxItems":9}` | false | — | Slots that take one: drop side, stairs, planted steps of a slope, verge, curb, foot of stairs or walls, corners of squares and junctions, lots. |
| `side` | `{"kind":"enum","values":["both","alternate","water","land"]}` | false | — | Both sides at once, left and right in turn, or only the side nearer to or farther from water. |
| `spacing` | `{"kind":"vec2","unit":"block","min":1,"max":256}` | true | — | Distance from one to the next; write this or density. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | true | — | Share of the slot cells that carry one. |
| `group` | `{"kind":"vec2","unit":"plain","min":1,"max":64}` | true | `"(1, 1)"` | How many stand together. |
| `order` | `{"kind":"enum","values":["even","mixed"]}` | false | — | even keeps the shares in one repeating order, mixed draws each from the seed of its place. |
| `attach` | `{"kind":"enum","values":["ground","wall"]}` | false | — | What holds it. |
| `clear` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":16}` | false | — | Free distance to doors, windows and other things along the edge. |
| `post` | `{"kind":"ref","target":"export"}` | true | — | Makes a run along the slot, with this post at both ends. |
| `from` | `{"kind":"enum","values":["foot","top"]}` | true | — | Of attach = wall: where on the wall it starts. |
| `reach` | `{"kind":"vec2","unit":"block","min":0,"max":64}` | true | — | Of attach = wall: how far it grows from its start. |

### `export_light`

A road light for street.lights, square.center and at.use: its model and where the planner may stand it.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `spacing` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":256}` | true | — | Urban: most distance between lamps along a run; left out, anchors only. |
| `separation` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | false | — | Least distance to any other road light. |
| `clear` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":8}` | false | — | Free cells round the foot: walks, door views and other things. |
| `rise` | `{"kind":"number","unit":"block","min":0,"max":1}` | false | — | Most the ground round the foot may differ; a difference takes a plinth. |
| `plinth` | `{"kind":"ref","target":"export"}` | false | — | Surface of the one-block plinth on a slope. |

### `export_look`

export look name { preset = sunlit_voxel; ... }. A look block (preset, sun, fog, clouds, weather) for world look.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_prop`

export prop name = "./lamp.ashfox"; or export prop name = alias.design;. Still object for populate.use: a file, or a named design of a structure file.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_quality`

export design name : quality_profile { base = balanced; }. World rendering profile.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `export_square`

The frame of a square for plaza.style and for the ends and junctions of streets.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `field` | `{"kind":"ref","target":"export"}` | false | — | Surface inside the rings. |
| `center` | `{"kind":"ref","target":"export"}` | true | — | One object in the middle. |
| `outside` | `{"kind":"ref","target":"export"}` | true | — | What borders the square. |
| `bypass` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | true | — | Width kept free round the centre; a square with a centre states it. |

### `export_street`

A class of streets for path.street: widths, section, steps, ends and edges.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | true | — | Constant width of the travel way; state it or a profile. |
| `bend` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | false | — | Radius of the tightest turn. |
| `grade` | `{"kind":"number","unit":"plain","min":0,"max":1}` | false | — | Steepest climb, rise over run: 0.5 is a half step in each block, 1 a stair. |
| `headroom` | `{"kind":"number","integer":true,"unit":"block","min":2,"max":32}` | false | — | Height kept free over the way. |
| `setback` | `{"kind":"vec2","unit":"block","min":0,"max":64}` | false | — | Distance from the edge of the street to a facade. |
| `shore_limit` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":64}` | false | — | Nearest the street may come to water; never given up. |
| `shore_wish` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":256}` | false | — | Distance to water the street seeks; being off it costs length. |
| `turn_cost` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":256}` | false | — | Length of street that one turn counts as when routes are compared. |
| `span` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":256}` | false | — | Longest deck of one pier over water; no two piers come closer. 0b lays none. |
| `crossing_every` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":4096}` | true | — | Distance between crossings; crossings stand at junctions only without it. |
| `junction` | `{"kind":"ref","target":"export"}` | false | — | Surface where streets meet. |
| `crossing` | `{"kind":"ref","target":"export"}` | false | — | Surface of crossings. |
| `stair` | `{"kind":"ref","target":"export"}` | false | — | Surface of stairs and half steps. |
| `edges` | `{"kind":"ref","target":"export"}` | true | — | What stands along the street. |
| `lot_edge` | `{"kind":"ref","target":"export"}` | true | — | What closes the front of a lot, such as a hedge or a wall. |
| `lights` | `{"kind":"ref","target":"export"}` | true | — | Road lights at junctions, entrances and, with a spacing, between. |

### `export_structure`

export structure name = "./house.ashfox" { plinth = 2b; foundation = stone; vines = [east, west]; }. Building for place.use. Its doors become the entrances.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `plinth` | `{"kind":"number","integer":true,"unit":"block","min":0,"max":16}` | false | — | Deepest plinth under the floor; 0b stands on level ground only. |
| `foundation` | `{"kind":"ref","target":"export"}` | true | — | Faces the plinth and the cut or fill edge of its lot; a plinth above 0b needs it. |
| `vines` | `{"kind":"list","of":{"kind":"enum","values":["north","south","east","west"]},"maxItems":4}` | false | — | Faces that what grows from the top of a wall may drape; [] for none. |

### `export_surface`

Ground of a terrain, or paving of a path, street or square: one material, or a mix.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `patch` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | true | `"3b"` | Size of the noise patches in whole blocks. |

### `export_terrain`

Heights, sea level, landforms, and ground surfaces for terrain.preset.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | false | — | Ground height before relief and landforms. |
| `relief` | `{"kind":"number","unit":"metre","min":0,"max":512}` | false | — | Height of the rolling noise added to the base; 0m is flat. |
| `sea` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | false | — | Sea level; ground below it is under water. |
| `max_slope` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":64}` | true | `"2"` | Largest step to a neighbour cell, in half blocks, that still takes a building. |
| `top` | `{"kind":"ref","target":"export"}` | false | — | Surface of the ground where no other role applies. |
| `soil` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface below the skin, down to soil_depth. When written, needs soil_depth. |
| `rock` | `{"kind":"ref","target":"export"}` | true | `"soil"` | Surface of steep cells, and of the ground below soil_depth. When written, needs rock_slope and soil_depth. |
| `shore` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface of dry cells within shore_width of water. When written, needs shore_width. |
| `bed` | `{"kind":"ref","target":"export"}` | true | `"top"` | Surface of the ground under water. |
| `soil_depth` | `{"kind":"number","unit":"block","min":0,"max":64}` | true | — | Depth of the soil under the skin. |
| `rock_slope` | `{"kind":"number","unit":"plain","min":0,"max":64}` | true | — | Rise over run from which a dry cell is steep; 1 is 45 degrees. |
| `shore_width` | `{"kind":"number","unit":"block","min":0,"max":64}` | true | — | Width of the shore from the water, in whole blocks. |

### `export_terrain_source`

export terrain_source name { preset = alias.name; size = (256m, 256m); ... }. One terrain of a world, for terrain.source: the fields of a terrain block except priority, with its volume and district blocks.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |

### `fixture_appearance`

Light selection and halo

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `weight` | `{"kind":"number","unit":"none","min":5e-324,"max":1.7976931348623157e+308}` | false | — | Positive finite selection weight. |
| `halo` | `{"kind":"bool"}` | false | — | Allow a halo around the emitter. |

### `fixture_light`

Lamp origin in metres and output

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `colors` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Palette per placement. |
| `radius` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Falloff radius. |
| `intensity` | `{"kind":"number","unit":"none","min":5e-324}` | false | — | Light output. |
| `height` | `{"kind":"number","unit":"none","min":5e-324}` | true | — | Height above the base. |
| `reach` | `{"kind":"number","unit":"none"}` | true | — | Reach along the forward axis. |
| `fixture` | `{"kind":"tag"}` | false | — | Fixture appearance design. |
| `shadow` | `{"kind":"bool"}` | true | `false` | Cast shadows. |

### `fixture_roles`

Building lamps and unbound model sockets

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `enclosed` | `{"kind":"tag"}` | false | — | Appearance of an enclosed lamp. |
| `outside` | `{"kind":"tag"}` | false | — | Appearance of a lamp in open air. |
| `socket` | `{"kind":"record","schema":"fixture_light"}` | false | — | Light for a model socket without a fixture binding. |

### `furniture_palette`

Interior surfaces

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `wood` | `{"kind":"tag"}` | false | — | Primary wood. |
| `dark_wood` | `{"kind":"tag"}` | false | — | Dark wood. |
| `trim` | `{"kind":"tag"}` | false | — | Trim. |
| `metal` | `{"kind":"tag"}` | false | — | Hardware. |
| `stone` | `{"kind":"tag"}` | false | — | Stone. |
| `fabric` | `{"kind":"tag"}` | false | — | Fabric. |
| `highlight_tile` | `{"kind":"tag"}` | false | — | Highlights. |
| `art` | `{"kind":"tag"}` | false | — | Wall art. |
| `display_tile` | `{"kind":"tag"}` | false | — | Shelf ornament. |

### `interior_mood`

Indoor lighting

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `fixture_tint` | `{"kind":"color"}` | false | — | Lamp tint. |
| `strip` | `{"kind":"color"}` | false | — | Strip tint. |
| `fire_tint` | `{"kind":"color"}` | false | — | Ember tint. |
| `ember_core` | `{"kind":"color"}` | false | — | Hot fire_tint tint. |
| `sun_dir` | `{"kind":"vec3","unit":"none"}` | false | — | Default sunlight direction. |

### `interior_profile`

Interior profile

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `layer` | `{"kind":"enum","values":["floor_pattern","baseboard","wainscot","molding","ceiling","truss","partition","alcove","railing","drapery"]}` | false | — | Layer this profile can fill. |
| `parts` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":64}` | true | `[]` | Boxes in the frame of the layer. |
| `corners` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":8}` | true | `[]` | Boxes at each room corner. |
| `shallow` | `{"kind":"list","of":{"kind":"record","schema":"profile_part"},"maxItems":16}` | true | `[]` | Alcove boxes where the wall is too thin to carve. |
| `depth` | `{"kind":"vec2","unit":"none"}` | true | — | Depth range of a shallow alcove. |
| `sill` | `{"kind":"number","unit":"none","min":0,"max":32}` | true | `0` | Default lift of a shallow alcove. |
| `form` | `{"kind":"enum","values":["curtain","slits","panel","pennant","strands","chain","cable","pipe"]}` | true | — | Hanging geometry of a drapery. |
| `accent` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Second surface role of a drapery. |
| `surface` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Surface role of a drapery. |
| `open` | `{"kind":"bool"}` | true | `false` | The ceiling shows the slab above and the truss of the style. |
| `block` | `{"kind":"tag"}` | true | — | Block default role for block exports. |
| `audio` | `{"kind":"record","schema":"vignette_audio"}` | true | — | Sound at the profile. |

### `item`

item name { } in an export edge.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `use` | `{"kind":"ref","target":"export"}` | false | — | The prop or block to set. |
| `weight` | `{"kind":"number","unit":"plain","min":0,"max":1000}` | false | — | Relative share among the items of the edge rule. |

### `junction_square`

junction_square { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `square` | `{"kind":"ref","target":"export"}` | false | — | Square that a great junction becomes. |
| `size` | `{"kind":"vec2","unit":"block","min":1,"max":256}` | false | — | Width and depth of the square. |
| `rank` | `{"kind":"enum","values":["access","local","central"]}` | false | — | Lowest rank one of the streets must have. |
| `arms` | `{"kind":"number","integer":true,"unit":"plain","min":3,"max":8}` | false | — | Fewest arms that make the junction a square. |

### `landform`

landform name { } in an export terrain.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `kind` | `{"kind":"enum","values":["basin","ridge"]}` | false | — | A basin lowers the ground, a ridge raises it. |
| `at` | `{"kind":"vec2","unit":"metre","min":-32768,"max":32768}` | false | — | Centre (x, z) from the terrain centre. |
| `radius` | `{"kind":"number","unit":"metre","min":0,"max":32768}` | false | — | Distance at which the landform fades out. |
| `delta` | `{"kind":"number","unit":"metre","min":0,"max":1024}` | false | — | Depth of a basin or height of a ridge. |
| `retain_water` | `{"kind":"enum","values":["true","false"]}` | true | `"true"` | Of a basin: false lets its water out, so no lake stands in it above sea level. |

### `layer`

layer name { } in an export surface: one material.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `block` | `{"kind":"ref","target":"export"}` | false | — | A surface, or a form = full block. |
| `weight` | `{"kind":"number","unit":"plain","min":0,"max":1000}` | false | — | Relative share in the middle of a paving and on the ground; some layer must be above 0. |
| `edge` | `{"kind":"number","unit":"plain","min":0,"max":1000}` | true | — | Relative share in a shoulder, the weight when left out; some layer must be above 0. |

### `leaf_cluster`

Species leaf cluster maps

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `size` | `{"kind":"number","unit":"texel","min":1,"max":512,"integer":true}` | true | `128` | Texels per block edge. |
| `seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | false | — | Repeatable pattern seed (procedural). |
| `shape` | `{"kind":"enum","values":["lobed","ovate","needle","frond","lanceolate","blossom","palmate","cordate","scale","bipinnate","fan","vine"]}` | false | — | Botanical cluster silhouette. |
| `accent` | `{"kind":"enum","values":["none","berry","snow"]}` | true | `"none"` | Optional cluster accent. |
| `accent_ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":4}` | true | `[]` | Optional accent colours. |
| `twig_color` | `{"kind":"color"}` | true | — | Optional interior shoot and petiole colour. |
| `density` | `{"kind":"number","unit":"none","min":0.3,"max":1,"integer":false}` | true | `0.72` | Target interior foliage coverage. |
| `leaf_scale` | `{"kind":"number","unit":"none","min":0.4,"max":2,"integer":false}` | true | `1` | Relative leaf blade size. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours (procedural). |
| `profile` | `{"kind":"tag"}` | true | — | Local or imported ramp profile for a single base colour. |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters (procedural). |
| `relief` | `{"kind":"number","unit":"none","min":0,"max":0.05,"integer":false}` | true | `0` | Relief depth in metres. Omit for a flat tile. |
| `slope_strength` | `{"kind":"number","unit":"none","min":0,"max":4,"integer":false}` | true | `1` | Multiplier for the tangent-space slope. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |
| `translucency` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Transmitted light fraction. |

### `look_preset`

Look

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `implicit` | `{"kind":"bool"}` | true | `false` | Select this standard record when look is omitted. |
| `zenith` | `{"kind":"color"}` | false | — | Zenith. |
| `horizon` | `{"kind":"color"}` | false | — | Horizon. |
| `sun_halo` | `{"kind":"color"}` | false | — | Sun halo. |
| `horizon_glow` | `{"kind":"number","unit":"ratio"}` | false | — | Horizon glow. |
| `alpenglow` | `{"kind":"number","unit":"ratio"}` | false | — | Alpenglow. |
| `mie_halo` | `{"kind":"number","unit":"ratio"}` | false | — | Mie halo. |
| `sun_key_r` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key r. |
| `sun_key_g` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key g. |
| `sun_key_b` | `{"kind":"number","unit":"ratio"}` | false | — | Sun key b. |
| `sun_elevation` | `{"kind":"number","unit":"degree"}` | false | — | Sun elevation. |
| `sun_azimuth` | `{"kind":"number","unit":"degree"}` | false | — | Sun azimuth. |
| `sky_bounce_r` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce r. |
| `sky_bounce_g` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce g. |
| `sky_bounce_b` | `{"kind":"number","unit":"ratio"}` | false | — | Sky bounce b. |
| `ground_bounce` | `{"kind":"color"}` | false | — | Ground bounce. |
| `ambient_r` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient r. |
| `ambient_g` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient g. |
| `ambient_b` | `{"kind":"number","unit":"ratio"}` | false | — | Ambient b. |
| `fog_color` | `{"kind":"color"}` | false | — | Fog color. |
| `fog_density` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Fog density. |
| `fog_height_falloff` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Fog height falloff. |
| `cloud_altitude` | `{"kind":"number","unit":"none","integer":true,"min":0}` | false | — | Cloud altitude. |
| `cloud_coverage` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Cloud coverage. |
| `cloud_density` | `{"kind":"number","unit":"ratio","min":0}` | true | `1` | Cloud optical density. |
| `cloud_contrast` | `{"kind":"number","unit":"ratio","min":0}` | true | `1` | Cloud luminance contrast. |
| `weather_rain` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial precipitation intensity. |
| `weather_wetness` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial surface wetness. |
| `weather_puddle_level` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Initial standing puddle level. |
| `weather_ripple_rate` | `{"kind":"number","unit":"ratio","min":0}` | true | `0` | Surface rain ripple frequency in Hz. |
| `planet` | `{"kind":"asset"}` | false | — | Local planet_profile design. |
| `timeline` | `{"kind":"asset"}` | false | — | Local world_timeline design. |
| `exposure_ev` | `{"kind":"number","unit":"ratio"}` | false | — | Camera compensation in stops. |
| `grade_saturation` | `{"kind":"number","unit":"ratio","min":0,"max":2}` | true | `1` | Display chroma multiplier in [0, 2]. |
| `grade_shadow_fade` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Low-luminance chroma fade toward charcoal in [0, 1]. |
| `grade_highlight_fade` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0` | Bright-shoulder chroma neutralization in [0, 1]. |
| `grade_contrast` | `{"kind":"number","unit":"ratio","min":0.5,"max":2}` | true | `1` | Black- and white-preserving midtone contrast in [0.5, 2]. |
| `block_light` | `{"kind":"color"}` | false | — | Block light. |
| `night_emissive_gain` | `{"kind":"number","unit":"ratio","min":0}` | false | — | Night emissive gain. |
| `anchor_stage` | `{"kind":"tag"}` | false | — | Anchor stage. |

### `material_family`

Surface optics and weather response

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `implicit` | `{"kind":"bool"}` | true | `false` | Use for surfaces omitting their material. |
| `f0` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Linear dielectric reflectance. Omit for a conductor whose albedo supplies reflectance. |
| `coat` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Clearcoat fraction. |
| `coat_roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Clearcoat roughness. |
| `micro_roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Roughness variation amplitude. |
| `porosity` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Pore fraction. |
| `foliage` | `{"kind":"bool"}` | true | `false` | Use leaf transmission. |
| `weather` | `{"kind":"tag"}` | false | — | Weather response design. |
| `pigment` | `{"kind":"tag"}` | false | — | Palette material for the texture. |

### `opening_style`

Window dressing

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `plinth_trim` | `{"kind":"bool"}` | true | — | Use the plinth surface for opening trim. |

### `paint_stroke`

Tapered stroke in texture pixels

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | `{"kind":"vec2","unit":"none"}` | false | — | Start point from the upper left. |
| `to` | `{"kind":"vec2","unit":"none"}` | false | — | End point from the upper left. |
| `via` | `{"kind":"vec2","unit":"none"}` | true | — | Control point that bends the stroke towards it. |
| `width` | `{"kind":"number","unit":"none","min":1,"max":128,"integer":false}` | false | — | Starting diameter. |
| `tip` | `{"kind":"number","unit":"none","min":0,"max":128,"integer":false}` | true | `0` | Final diameter. |
| `ink` | `{"kind":"number","unit":"none","min":0,"max":15,"integer":true}` | false | — | Zero-based ramp index. |

### `palette_material`

Linear optics and micro-relief

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `band` | `{"kind":"enum","values":["roofs","terrain","roads","walls"]}` | true | — | Luminance band. |
| `area` | `{"kind":"enum","values":["primary","secondary","accent"]}` | false | — | Area mask. |
| `state` | `{"kind":"enum","values":["dry","wet","water","metal","glass"]}` | false | — | Surface state. |
| `albedo` | `{"kind":"list","of":{"kind":"number","unit":"none","min":0,"max":1},"minItems":3,"maxItems":3}` | false | — | Linear Rec. 709 reflectance. |
| `roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Perceptual roughness. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0` | Metal fraction. |
| `coat` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0` | Clearcoat fraction. |
| `alpha` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `1` | Opacity. |
| `emission` | `{"kind":"list","of":{"kind":"number","unit":"none","min":0,"max":1.7976931348623157e+308},"minItems":3,"maxItems":3}` | true | — | Linear emitted light. |
| `ior` | `{"kind":"number","unit":"none","min":1,"max":4}` | true | `1.5` | Refractive index. |
| `transmission` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0` | Transmitted light fraction. |
| `frequency` | `{"kind":"list","of":{"kind":"number","unit":"none","min":0,"max":256},"minItems":2,"maxItems":2}` | true | — | Micro-relief cycles per metre along each axis. |
| `rms_height` | `{"kind":"number","unit":"none","min":0,"max":0.05}` | true | `0` | RMS micro-height in metres. |
| `relief_roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0` | Roughness change per unit RMS relief. |
| `polish` | `{"kind":"number","unit":"none","min":-2,"max":2}` | true | `0` | Signed aggregate polish. |
| `snow` | `{"kind":"bool"}` | true | `false` | Use for deposited snow. |
| `plate` | `{"kind":"bool"}` | true | `false` | Use plate geometry for fibres. |
| `variation` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0.12` | Fracture tone variation. |
| `directional` | `{"kind":"bool"}` | true | `false` | Lay tiles in directional courses. |
| `clay` | `{"kind":"bool"}` | true | `false` | Use the curved tile cross section. |

### `particle_layout`

Emitter anchors

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `props` | `{"kind":"asset"}` | false | — | Local design with point attachments. |
| `structures` | `{"kind":"asset"}` | false | — | Local design with building attachments. |

### `path`

A street or track through a zone. Paths with rank central are allowed only in medium or large zones. A zone with paths states loops.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block that contains this path. |
| `rank` | `{"kind":"enum","values":["access","local","central"]}` | false | — | Network tier; central forbids small. |
| `from` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza where this path starts. |
| `to` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza where this path ends. |
| `links` | `{"kind":"list","of":{"kind":"ref","target":"local"},"maxItems":9007199254740991}` | true | `"[]"` | Optional connected paths or plazas, written as [a, b]. |
| `street` | `{"kind":"ref","target":"export"}` | false | — | Pack street class: width, section, steps, ends and edges. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Pack surface of the travel way. |
| `pier` | `{"kind":"ref","target":"export"}` | true | — | Deck surface of a supported pier over water; without it the path stays on land. |

### `place`

Buildings on the lots of a zone. A zone that places structures states walk_width and walk_surface. side is a side of a path: it needs front = a path.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `mount` | `{"kind":"enum","values":["floor","ceiling","north","east","south","west","floating"]}` | true | — | Contact normal, or floating for an explicit free transform. When written, needs at. |
| `owner` | `{"kind":"ref","target":"local"}` | true | — | The single placement carrying this contact. When written, needs at. |
| `search` | `{"kind":"vec2","unit":"block","min":-16383,"max":16383}` | true | — | Inclusive signed vertical offsets from at, in whole blocks. Closest first, lower first on ties. When written, needs at. |
| `clearance` | `{"kind":"number","unit":"block","min":0,"max":16383}` | true | — | Free height beyond the structure, below for a ceiling mount. |
| `join` | `{"kind":"enum","values":["bridge","stairs","column","hanging"]}` | true | — | Join two sockets with repeated copies of the structure. When written, needs start and end. |
| `start` | `{"kind":"tag"}` | true | — | First place.socket of a join. When written, needs join. |
| `end` | `{"kind":"tag"}` | true | — | Last place.socket of a join. When written, needs join. |
| `at` | `{"kind":"vec3","unit":"block"}` | true | — | Fixed world origin of one structure, in blocks from the domain centre. |
| `turn` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":3}` | true | — | Quarter turns from south towards east. When written, needs at. |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block where structures are placed. |
| `use` | `{"kind":"ref","target":"export"}` | false | — | Structure to place, or [a, b, ...] with at least two that alternate in that order. |
| `count` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":10000}` | false | — | Exact whole number of structures to place, from 1 to 10000. |
| `front` | `{"kind":"ref","target":"local"}` | true | — | Optional local path or plaza that lots should face. |
| `side` | `{"kind":"enum","values":["water","land"]}` | true | — | Which side of the path named in front the lots stand on: the one nearer water, or the other. |
| `support` | `{"kind":"enum","values":["land","shore","water"]}` | true | `"land"` | land stands on dry ground; shore stands across the bank, entry and approach dry and the rest over water; water stands on the water surface. |

### `planet_profile`

Spherical atmosphere and solar disc

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `radius_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Surface radius in km. |
| `atmosphere_radius_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Outer radius in km, above the surface. |
| `rayleigh_per_km` | `{"kind":"vec3","unit":"none"}` | false | — | Rayleigh RGB scattering per km. |
| `rayleigh_height_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Rayleigh scale height in km. |
| `mie_scattering_per_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Aerosol scattering per km. |
| `mie_absorption_per_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Aerosol absorption per km. |
| `mie_height_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Aerosol scale height in km. |
| `ozone_absorption_per_km` | `{"kind":"vec3","unit":"none"}` | false | — | Ozone RGB absorption per km. |
| `ozone_peak_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Altitude of peak ozone density in km. |
| `ozone_half_width_km` | `{"kind":"number","unit":"none","min":0}` | false | — | Half-width of triangular ozone layer in km. |
| `sun_rgb` | `{"kind":"vec3","unit":"none"}` | false | — | Direct sun chromaticity at the reference elevation. |
| `sky_rgb` | `{"kind":"vec3","unit":"none"}` | false | — | Daylight sky fill chromaticity. |
| `moon_rgb` | `{"kind":"vec3","unit":"none"}` | false | — | Moonlight chromaticity. |
| `night_zenith` | `{"kind":"vec3","unit":"none"}` | false | — | Night zenith tint in linear RGB. |
| `night_horizon` | `{"kind":"vec3","unit":"none"}` | false | — | Night horizon tint in linear RGB. |
| `moon_elevation_deg` | `{"kind":"number","unit":"none","min":0,"max":90}` | false | — | Lunar key elevation in degrees. |
| `twilight_deg` | `{"kind":"number","unit":"none","min":0,"max":90}` | false | — | Twilight half-width in degrees. |
| `storm_attenuation` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Fraction of direct light lost in a storm. |
| `sun_radius_rad` | `{"kind":"number","unit":"none","min":0}` | false | — | Solar angular radius in radians. |
| `refraction_rad` | `{"kind":"number","unit":"none","min":0}` | false | — | Horizon refraction in radians. |

### `plaza`

An open paved square in a zone. Set at and frame together so the plaza origin has an explicit coordinate space. A zone with plazas states civic.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `in` | `{"kind":"ref","target":"local"}` | false | — | Local zone block that contains this plaza. |
| `size` | `{"kind":"vec2","unit":"block","min":0,"max":4096}` | false | — | Plaza width and depth (w, d) in blocks or metres. |
| `at` | `{"kind":"vec2","unit":"block","min":-32768,"max":32768}` | true | — | Optional 2D plaza center (x, z) in blocks or metres; requires frame. |
| `frame` | `{"kind":"enum","values":["zone","terrain","world"]}` | true | — | Coordinate space for plaza at. |
| `tolerance` | `{"kind":"number","unit":"block","min":0,"max":4096}` | true | `"0b"` | How far from at the plaza may be moved to fit the ground. When written, needs at and frame. |
| `links` | `{"kind":"list","of":{"kind":"ref","target":"local"},"maxItems":9007199254740991}` | true | `"[]"` | Optional connected paths or plazas, written as [a, b]. |
| `style` | `{"kind":"ref","target":"export"}` | false | — | Pack square: its field, rings, centre and surroundings. |

### `populate`

Props or actors along a path or over a zone. Choose along with exactly one of spacing or count, or in with exactly one of density or count. An actor with flight_clearance flies: leave support out.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `along` | `{"kind":"ref","target":"local"}` | true | — | Linear target path or plaza; pair with spacing or count. |
| `in` | `{"kind":"ref","target":"local"}` | true | — | Area target zone; pair with density or count. |
| `use` | `{"kind":"ref","target":"export"}` | false | — | Pack block, prop or actor export to scatter or spawn. |
| `spacing` | `{"kind":"number","unit":"block","min":1,"max":4096}` | true | — | Distance between items in blocks or metres; use only with along. |
| `density` | `{"kind":"number","unit":"plain","min":0,"max":1}` | true | — | Share of area to fill, above 0 up to 1; use only with in. |
| `count` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":100000}` | true | — | Exact whole number of items, from 1 to 100000. |
| `support` | `{"kind":"enum","values":["land","shore","water"]}` | true | `"land"` | land is dry ground; shore is dry ground beside water; water is the water surface. Leave it out for a flying actor. |

### `preview`

A named camera view. at and target come together and are two different points.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `camera` | `{"kind":"enum","values":["perspective","top","front","back","left","right"]}` | true | — | Projection: top is a map from above. |
| `at` | `{"kind":"vec3","unit":"block"}` | true | — | Camera point (x, y, z) from the terrain centre, y up. |
| `target` | `{"kind":"vec3","unit":"block"}` | true | — | Point (x, y, z) that the camera looks at. |
| `size` | `{"kind":"vec2","unit":"plain"}` | true | — | Picture (width, height) in pixels, 16 to 2048. |
| `stage` | `{"kind":"tag"}` | true | — | Timeline stage identifier. |
| `weather` | `{"kind":"enum","values":["clear","rain","snowstorm","ashfall"]}` | true | — | Replaces that of the look. |
| `rain` | `{"kind":"number","unit":"plain"}` | true | — | Rain, 0 to 1; replaces that of the look. |
| `wetness` | `{"kind":"number","unit":"plain"}` | true | — | Wetness, 0 to 1; replaces that of the look. |
| `look` | `{"kind":"tag"}` | true | — | A look preset such as golden_hour; replaces that of the world. |
| `quality` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Quality tier. |
| `background` | `{"kind":"enum","values":["environment","transparent"]}` | true | — | transparent leaves out the sky and keeps its light. |

### `profile`

profile { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `distance` | `{"kind":"list","of":{"kind":"number","unit":"block","min":0,"max":65536},"maxItems":9007199254740991}` | false | — | Distances along the street, rising, from its end with the lesser x, then z. |
| `width` | `{"kind":"list","of":{"kind":"number","unit":"block","min":1,"max":64},"maxItems":9007199254740991}` | false | — | Width of the travel way at each distance. |

### `profile_part`

Profile box

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `u` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Ends along the run, in 1/16 block from u_at. |
| `y` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Bottom and top, in 1/16 block from y_at. |
| `v` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Ends across the run, in 1/16 block from v_at. |
| `u_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame length each u end starts at. |
| `y_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame height each y end starts at. |
| `v_at` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Fraction of the frame width each v end starts at. |
| `tile` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | false | — | Surface role of the room style. |
| `odd_tile` | `{"kind":"enum","values":["primary","alternate","edge","wall","plinth","ceiling","timber","metal","stone","fabric","highlight","trim","glazing","pane","foliage","pipe"]}` | true | — | Surface role on every second cell. |
| `tint` | `{"kind":"color"}` | true | — | Fixed tint. |
| `odd_tint` | `{"kind":"color"}` | true | — | Tint on every second cell. |
| `glow` | `{"kind":"bool"}` | true | `false` | Emit light in the strip color of the room. |
| `lit` | `{"kind":"bool"}` | true | `false` | Draw only when the room has a strip light color. |
| `layer` | `{"kind":"enum","values":["opaque","emissive","translucent","cutout"]}` | true | — | Render pass. |
| `every` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Repeat period along u and v; 0 places once. |
| `start` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | First repeat position along u and v. |
| `rise` | `{"kind":"number","unit":"none","min":-32767,"max":32767}` | true | `0` | Stepped climb across v; negative climbs from the far end. |
| `variant` | `{"kind":"number","unit":"none","min":0,"max":7,"integer":true}` | true | — | Cell variant that draws this box; all. |
| `min` | `{"kind":"vec3","unit":"none"}` | true | `[0,0,0]` | Smallest frame length, height and width. |
| `role` | `{"kind":"enum","values":["trim","overhead","truss","grate","divider","door","rail","inset","recess"]}` | true | — | Collision and clearance role. |
| `shade` | `{"kind":"bool"}` | true | `false` | Take contact shading. |
| `flat` | `{"kind":"bool"}` | true | `false` | Draw only the top and bottom faces of a thin box. |

### `quality_profile`

Named rendering profile. Each omitted group uses the base recipe.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | false | — | Base rendering recipe. |
| `look` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Shadows, lighting and surface detail. |
| `post` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Screen passes and bloom pyramid. |
| `sampling` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Temporal sampling and reconstruction. |
| `gi` | `{"kind":"enum","values":["ultra","high","balanced","mobile"]}` | true | — | Voxel light transport and ray tracing. |
| `bloom_onset` | `{"kind":"number","unit":"none","min":0,"max":65504}` | true | — | Exposed linear bloom onset. |
| `bloom_knee` | `{"kind":"number","unit":"none","min":0,"max":65504}` | true | — | Bloom transition half width. |
| `bloom_energy` | `{"kind":"number","unit":"none","min":0,"max":65504}` | true | — | Additive bloom gain. |
| `clear_air` | `{"kind":"number","unit":"metre","min":0}` | true | — | Distance before height fog. |
| `art_policy` | `{"kind":"enum","values":["warning","error"]}` | true | — | Report stock nonmetal, visibility and luminance targets at this severity. |

### `ramp_profile`

OKLCH shadow and light response.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `shadow_hue_target` | `{"kind":"number","unit":"none","min":0,"max":360,"integer":false}` | false | — | Shadow hue target in degrees. |
| `shadow_hue_pull` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Shadow hue pull. |
| `light_hue_target` | `{"kind":"number","unit":"none","min":0,"max":360,"integer":false}` | false | — | Light hue target in degrees. |
| `light_hue_pull` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Light hue pull. |
| `shadow_drop` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Shadow drop. |
| `light_lift` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Light lift. |
| `shadow_chroma_scale` | `{"kind":"number","unit":"none","min":0,"max":4,"integer":false}` | false | — | Shadow chroma scale. |
| `light_chroma_scale` | `{"kind":"number","unit":"none","min":0,"max":4,"integer":false}` | false | — | Light chroma scale. |
| `hue_threshold` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Hue threshold. |
| `tint_gain` | `{"kind":"number","unit":"none","min":0,"max":4,"integer":false}` | false | — | Tint gain. |
| `tint_limit` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Tint limit. |

### `relief_pattern`

Tile relief

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `depth` | `{"kind":"number","unit":"metre","min":0,"max":0.05}` | true | — | Height range in metres when the surface does not specify one. |

### `resident`

NPC

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Model reference. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":50}` | true | `1.2` | Metres per second. |
| `flight_clearance` | `{"kind":"expression"}` | true | — | Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m. |

### `ring`

ring name { } in an export square.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | false | — | Width of the ring; rings are written from outside to inside. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the ring. |
| `edges` | `{"kind":"ref","target":"export"}` | true | — | What the ring carries. |
| `opening` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | true | — | Least width of the gaps where streets and doors cross what it carries. When written, needs edges. |

### `river`

Named channel in a terrain or terrain_source.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `axis_x` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | false | — | Local X cells in downstream order. |
| `axis_z` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | false | — | Local Z cells in downstream order. |
| `levels` | `{"kind":"list","of":{"kind":"number","unit":"metre"},"maxItems":9007199254740991}` | false | — | Absolute water elevations in metres, never rising. |
| `width` | `{"kind":"number","unit":"metre","min":0}` | false | — | Full wet width in metres. |
| `depth` | `{"kind":"number","unit":"metre","min":0}` | false | — | Minimum bed depth below the local water surface in metres. |
| `outlet` | `{"kind":"enum","values":["sea","lake","river"]}` | false | — | Receiving water at the last cell. |
| `receiver` | `{"kind":"tag"}` | true | — | Name of the receiving river for a river outlet. |

### `room_finish`

Surface selectors

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `floor` | `{"kind":"tag"}` | true | — | Floor surface tag. |
| `wall` | `{"kind":"tag"}` | true | — | Wall surface tag. |
| `wainscot` | `{"kind":"bool"}` | true | — | Enable wall panels. |
| `floor_pattern` | `{"kind":"tag"}` | true | — | Floor profile. |
| `ceiling` | `{"kind":"tag"}` | true | — | Ceiling profile. |
| `baseboard` | `{"kind":"tag"}` | true | — | Base profile. |
| `molding` | `{"kind":"tag"}` | true | — | Crown profile. |
| `opening_style` | `{"kind":"tag"}` | true | — | Local opening_style record. |
| `wall_decor` | `{"kind":"tag"}` | true | — | Local wall_decor record. |

### `room_program`

Room furnishings

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `slots` | `{"kind":"list","of":{"kind":"record","schema":"room_slot"},"maxItems":64}` | true | `[]` | Furniture slots. |
| `finish` | `{"kind":"record","schema":"room_finish"}` | true | — | Surface finish. |

### `room_slot`

Furniture use

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Furniture selector. |
| `count` | `{"kind":"vec2","unit":"none"}` | true | — | Inclusive count range. |
| `density` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Placements per interior square block. |
| `group` | `{"kind":"tag"}` | true | — | Arrangement reference. |
| `required` | `{"kind":"bool"}` | true | `false` | Require coverage. |

### `search_terms`

Related search terms

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `groups` | `{"kind":"list","of":{"kind":"list","of":{"kind":"tag"},"maxItems":128},"maxItems":1024}` | false | — | Each group starts with the query followed by its related terms. |

### `sfx`

Choose one or more procedural layers. Each target increases linearly from 0 to 1.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `intensity` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0.5` | step.gain increases from 0.1 to 1. |
| `size` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0.5` | material.size increases from 0.5 to 2. |
| `hardness` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0.5` | material.hardness increases from 0 to 1. |
| `damping` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0.5` | material.damping increases from 0 to 1. |
| `variation` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | true | `0.5` | vary_pitch (± cents) increases from 0 to 100. |
| `material` | `{"kind":"enum","values":["flesh","metal","stone","wood","shell","jelly","bone","energy_membrane","glass"]}` | true | — | Physical role, required for body. |
| `action` | `{"kind":"enum","values":["mallet","scrape","bounce"]}` | true | `"mallet"` | Excitation of the body. |
| `bank` | `{"kind":"string"}` | true | — | Modal profile name or alias.name. Defaults to the material role. |
| `whoosh` | `{"kind":"record","schema":"sfx_layer"}` | true | — | The whoosh layer. |
| `transient` | `{"kind":"record","schema":"sfx_layer"}` | true | — | The transient layer. |
| `body` | `{"kind":"record","schema":"sfx_layer"}` | true | — | The body layer. |

### `sfx_layer`

One timed voice and an optional accent.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `at` | `{"kind":"number","unit":"second","min":0,"max":30}` | true | `0` | Start time. |
| `duration` | `{"kind":"number","unit":"second","min":0.02,"max":30}` | false | — | Duration of both steps. |
| `sweetener` | `{"kind":"string"}` | true | — | Local or imported accent voice. |

### `shoulder`

shoulder { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":8}` | false | — | Width of the shoulder on each side of the travel way. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the shoulder. |

### `sidewalk`

sidewalk { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | false | — | Width of the sidewalk on each side. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the sidewalk. |
| `curb` | `{"kind":"ref","target":"export"}` | true | — | Surface of a curb, a line of its own beside the travel way. |
| `rise` | `{"kind":"number","unit":"block","min":0,"max":0.5}` | false | — | How high curb and sidewalk stand over the way: 0b or 0.5b. |

### `steps`

steps { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `flight` | `{"kind":"number","integer":true,"unit":"block","min":2,"max":64}` | false | — | Longest climb along the way before a landing. |
| `landing` | `{"kind":"vec2","unit":"block","min":1,"max":64}` | false | — | Shortest and longest level landing between two flights. |
| `bank` | `{"kind":"ref","target":"export"}` | false | — | Surface of the bank or low wall beside a step. |

### `structure_audit`

Building checks

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | `{"kind":"record","schema":"asset_query"}` | false | — | Matching structure tags. |
| `stamp` | `{"kind":"enum","values":["tree","prop"]}` | true | — | Stamp and audit mechanism. |

### `structure_style`

Design defaults

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `architecture` | `{"kind":"tag"}` | false | — | Architecture key. |
| `trim_profile` | `{"kind":"tag"}` | false | — | Facade section key. |
| `block_palette` | `{"kind":"tag"}` | true | — | Vanilla block role prefix. Defaults to the architecture key. |
| `default_interior` | `{"kind":"bool"}` | true | `false` | Use when the room omits an architecture. |
| `mood` | `{"kind":"tag"}` | false | — | Default mood record. |
| `organic` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Construction variation. |
| `furnishings` | `{"kind":"record","schema":"furniture_palette"}` | false | — | Surface roles. |
| `floor_pattern` | `{"kind":"tag"}` | false | — | Floor profile. |
| `baseboard` | `{"kind":"tag"}` | false | — | Wall base profile, or none. |
| `wainscot` | `{"kind":"tag"}` | false | — | Lower wall profile, or none. |
| `molding` | `{"kind":"tag"}` | false | — | Upper wall profile, or none. |
| `ceiling` | `{"kind":"tag"}` | false | — | Ceiling profile, or none. |
| `truss` | `{"kind":"tag"}` | false | — | Roof support profile. |
| `timber` | `{"kind":"tag"}` | false | — | Structural material. |
| `sliding_doors` | `{"kind":"bool"}` | true | `false` | Slide door panels along the opening. |
| `strip_light_color` | `{"kind":"color"}` | true | — | Default strip color. |
| `primary_floor` | `{"kind":"tag"}` | false | — | Primary floor. |
| `alternate_floor` | `{"kind":"tag"}` | false | — | Alternate floor. |
| `edge_tile` | `{"kind":"tag"}` | false | — | Edge tile. |
| `wall_tile` | `{"kind":"tag"}` | false | — | Wall tile. |
| `plinth_tile` | `{"kind":"tag"}` | false | — | Plinth tile. |
| `ceiling_tile` | `{"kind":"tag"}` | false | — | Ceiling tile. |

### `support_rule`

Overhang limit

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `contact` | `{"kind":"tag"}` | true | — | Contact material the limit applies to; unset applies to every other block. |
| `reach` | `{"kind":"number","unit":"none","min":0,"max":32}` | false | — | Blocks a block may stand out sideways from what carries it. |

### `surface`

World material

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `finish` | `{"kind":"tag"}` | true | — | Surface finish design. |
| `relief_pattern` | `{"kind":"tag"}` | true | — | Relief pattern design. |
| `contact` | `{"kind":"tag"}` | true | — | Contact profile design. |
| `tiles` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Block face identifiers bound to this surface. |
| `texture` | `{"kind":"tag"}` | false | — | Source texture. |
| `roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Roughness. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Metal fraction. |
| `emissive` | `{"kind":"record","schema":"emission"}` | true | — | Light emitted by this surface. |
| `relief_depth` | `{"kind":"number","unit":"metre","min":0,"max":0.05}` | true | — | Physical relief depth in metres. |
| `relief_steps` | `{"kind":"number","unit":"none","min":0,"max":32,"integer":true}` | true | `32` | Maximum parallax steps before the quality cap. |
| `relief_fade_start` | `{"kind":"number","unit":"metre","min":0,"max":1024}` | true | `16` | Start of the parallax fade in metres. |
| `relief_fade_end` | `{"kind":"number","unit":"metre","min":0,"max":1024}` | true | `32` | End of the parallax fade in metres. |
| `patch_scale` | `{"kind":"number","unit":"metre","min":0,"max":1024}` | true | `4.5` | Rain patch wavelength in metres. Zero makes coverage uniform. |
| `fill_threshold` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0.36` | Patch coverage threshold. |
| `wet_darkening` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `1` | Strength of porous wet darkening. |
| `wet_roughness_floor` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0.04` | Perceptual roughness at full submersion. |
| `wall_coating` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | `0.48` | Fraction of rain coating on vertical walls. |
| `porosity` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Surface porosity in [0, 1] controlling wet darkening and absorption. |
| `variants` | `{"kind":"number","unit":"none","min":1,"max":255,"integer":true}` | true | `1` | Seeded texture choices per surface, selected by world block position. |
| `tiling` | `{"kind":"enum","values":["world","local"]}` | true | `"world"` | World repeats per metre. Local maps a single tile across the merged face. |
| `flags` | `{"kind":"record","schema":"surface_flags"}` | false | — | Interaction flags. |
| `pane` | `{"kind":"enum","values":["clear","tinted"]}` | true | — | Transparent pane with neutral or sampled tint. |
| `material` | `{"kind":"tag"}` | true | — | Material family design. |
| `substrate` | `{"kind":"asset"}` | true | — | Procedural surface under an overhang. |
| `pigment` | `{"kind":"tag"}` | true | — | Palette material overriding the family pigment. |
| `variation` | `{"kind":"enum","values":["rot4","mirror","offset","none"]}` | true | `"none"` | Per-face variation. |
| `connect` | `{"kind":"number","unit":"none","min":0,"max":5,"integer":true}` | true | `0` | Connected edge class. |
| `side` | `{"kind":"tag"}` | true | — | Surface on vertical faces. |
| `border` | `{"kind":"tag"}` | true | — | Adjacent edge material. |

### `surface_finish`

Tile finish

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Perceptual roughness when the surface does not specify one. |

### `surface_flags`

Surface behaviour flags

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `wet` | `{"kind":"bool"}` | true | `false` | Accept rain. |
| `snow` | `{"kind":"bool"}` | true | `false` | Accept snow. |
| `triplanar` | `{"kind":"bool"}` | true | `false` | Project on three axes. |
| `natural` | `{"kind":"bool"}` | true | `false` | Forms ground contact edges. |
| `architecture` | `{"kind":"bool"}` | true | `false` | Built surface. |
| `foliage` | `{"kind":"bool"}` | true | `false` | Plant surface. |
| `water` | `{"kind":"bool"}` | true | `false` | Water surface. |

### `surface_texture`

Seamless maps

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"enum","values":["procedural","pbr_maps"]}` | true | `"procedural"` | Texture source: procedural recipe or project-relative PNG PBR map set. |
| `size` | `{"kind":"number","unit":"texel","min":1,"max":512,"integer":true}` | true | `128` | Texels per block edge. |
| `seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | false | — | Repeatable pattern seed (procedural). |
| `profile` | `{"kind":"tag"}` | true | — | Local or imported ramp profile for a single base colour. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours (procedural). |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"texture_layer"},"maxItems":16}` | false | — | Weighted height operations (procedural). |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters (procedural). |
| `maps` | `{"kind":"record","schema":"texture_pbr_maps"}` | true | — | Project-relative PBR PNG maps (source = pbr_maps). |
| `contrast` | `{"kind":"number","unit":"none","min":0.1,"max":8,"integer":false}` | true | `1` | Height contrast around the midpoint. |
| `relief` | `{"kind":"number","unit":"none","min":0,"max":0.05,"integer":false}` | true | `0` | Relief depth in metres. Omit for a flat tile. |
| `slope_strength` | `{"kind":"number","unit":"none","min":0,"max":4,"integer":false}` | true | `1` | Multiplier for the tangent-space slope. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |

### `terrain`

Ground and water from a terrain export. Set at and frame together so the terrain origin has an explicit coordinate space.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"ref","target":"export"}` | true | — | A terrain_source export that defines this terrain; write only priority beside it. |
| `boundary` | `{"kind":"enum","values":["polygon","spline"]}` | true | — | Clockwise closed boundary in the source frame. When written, needs priority and boundary_x and boundary_z. |
| `boundary_x` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | Local X controls of the boundary. When written, needs boundary. |
| `boundary_z` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | Local Z controls of the boundary. When written, needs boundary. |
| `runoff` | `{"kind":"enum","values":["dry"]}` | true | — | Exclude the surface footprint from drainage. When written, needs priority. |
| `water_policy` | `{"kind":"enum","values":["declared"]}` | true | — | On the domain: no automatic streams, and only the water that the sources ask for. |
| `river_widths` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":0.25,"max":128},"maxItems":9007199254740991}` | true | — | Nondecreasing headwater, trunk and mouth widths of automatic reaches on the domain. |
| `cover_patch_period` | `{"kind":"number","unit":"block","min":1,"max":1024}` | true | — | On the domain: noise lattice spacing in whole blocks for mixing ground covers; default 9b. |
| `priority` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":16}` | true | — | Relative influence in powers of two. A scoped terrain needs a world origin. When written, needs at. |
| `weight` | `{"kind":"number","unit":"plain","min":0,"max":16}` | true | — | Nonnegative source multiplier. Zero disables the source. When written, needs priority. |
| `transition` | `{"kind":"number","unit":"block","min":0,"max":32767}` | true | — | Inward fade width at each horizontal edge. When written, needs priority. |
| `climate` | `{"kind":"vec2","unit":"plain","min":0,"max":100}` | true | — | Half-open interval on the seeded climate field. When written, needs priority. |
| `altitude` | `{"kind":"vec2","unit":"block","min":-16383,"max":16383}` | true | — | Half-open height band in absolute blocks. When written, needs priority. |
| `depth` | `{"kind":"vec2","unit":"block","min":0,"max":32767}` | true | — | Half-open band below the local surface. When written, needs priority. |
| `profile` | `{"kind":"enum","values":["slope","canyon","spine","scarp"]}` | true | — | Spline cross-section. Slope takes falloff, canyon cuts, spine sharpens and scarp rises on the positive cross-product side. When written, needs priority. |
| `gullies` | `{"kind":"list","of":{"kind":"number","unit":"metre","min":0},"maxItems":9007199254740991}` | true | — | Gully spacing and depth in metres on a spine or scarp. Omit for zero incision. When written, needs profile. |
| `erosion` | `{"kind":"number","unit":"plain","min":0,"max":1}` | true | — | Fraction of loose cover available for downhill transport above the angle of repose. When written, needs priority. |
| `terrace` | `{"kind":"number","unit":"block","min":0,"max":16383}` | true | — | Positive spacing of steps in elevation. When written, needs priority. |
| `phase` | `{"kind":"number","unit":"block","min":0,"max":16383}` | true | — | Elevation of the first terrace within a step. When written, needs terrace. |
| `axis_x` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | Local X coordinates of the spline controls. When written, needs priority. |
| `axis_z` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | Local Z coordinates of the spline controls. When written, needs priority. |
| `width` | `{"kind":"list","of":{"kind":"number","unit":"block","min":1,"max":65536},"maxItems":9007199254740991}` | true | — | Radius at each spline control. When written, needs priority. |
| `relief` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-16383,"max":16383},"maxItems":9007199254740991}` | true | — | Signed relief at each spline control. When written, needs priority. |
| `falloff` | `{"kind":"list","of":{"kind":"number","unit":"plain","min":0,"max":16},"maxItems":9007199254740991}` | true | — | Positive radial falloff exponent at each control. When written, needs priority. |
| `preset` | `{"kind":"ref","target":"export"}` | false | — | Pack export defining heights, sea level, and landforms. |
| `size` | `{"kind":"vec2","unit":"metre","min":0,"max":65536}` | false | — | Terrain width and depth in metres, written as (w, d). |
| `datum` | `{"kind":"number","unit":"metre","min":-1024,"max":1024}` | true | `"0m"` | Vertical reference height in metres on half-block ticks; defaults to 0m. |
| `at` | `{"kind":"vec3","unit":"metre","min":-32768,"max":32768}` | true | — | Optional 3D terrain origin offset (x, y, z) in metres; requires frame. |
| `frame` | `{"kind":"enum","values":["world","local"]}` | true | — | Coordinate space for terrain at (world or local). |

### `texture_layer`

Height operation

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `kernel` | `{"kind":"enum","values":["fbm","voronoi","cracks","planks","bricks","tiles","strata","speckle","fibers","bark","ripples","stripes","blotch","turf","overhang","bevel_frame","masonry_bevel","micro_fracture","plank_grain"]}` | false | — | Periodic pattern. |
| `scale` | `{"kind":"number","unit":"none","min":1,"max":256,"integer":true}` | true | `6` | Periods per tile. |
| `rows` | `{"kind":"number","unit":"none","min":1,"max":256,"integer":true}` | true | — | Brick course count per tile. |
| `stagger` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.5` | Horizontal brick row stagger in cells. |
| `octaves` | `{"kind":"number","unit":"none","min":1,"max":8,"integer":true}` | true | `3` | Noise frequency bands. |
| `amount` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `1` | Height weight. |
| `width` | `{"kind":"number","unit":"texel","min":0,"max":256,"integer":false}` | true | `1` | Line width at recipe resolution. |
| `phase` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Stripe or blade orientation shift in periods. |
| `pattern` | `{"kind":"enum","values":["vertical","horizontal","dashed","rings"]}` | true | `"vertical"` | Stripe layout. |
| `joint_depth` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.5` | Joint or groove depth. |
| `lip` | `{"kind":"number","unit":"none","min":0.05,"max":0.8,"integer":false}` | true | `0.22` | Mean overhang lip depth from the top edge. |
| `amplitude` | `{"kind":"number","unit":"none","min":0,"max":0.5,"integer":false}` | true | `0.08` | Overhang lip wave amplitude in tile fraction. |
| `border` | `{"kind":"number","unit":"none","min":0.02,"max":0.45,"integer":false}` | true | `0.14` | Bevel frame border width in tile fraction. |
| `recess` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.42` | Bevel frame inner panel recess depth. |
| `bevel` | `{"kind":"number","unit":"none","min":0.01,"max":0.3,"integer":false}` | true | — | Chamfer width fraction per masonry block. |
| `fracture_density` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | — | Branching crack density in [0, 1]. |
| `nails` | `{"kind":"bool"}` | true | — | Seat recessed nail heads along plank butt ends. |

### `texture_pbr_maps`

Project-relative PNG PBR map set.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `albedo` | `{"kind":"string"}` | false | — | Project-relative sRGB albedo PNG path. |
| `normal` | `{"kind":"string"}` | false | — | Project-relative linear +Y tangent-space normal PNG path. |
| `height` | `{"kind":"string"}` | false | — | Project-relative linear height PNG path. |
| `orm` | `{"kind":"string"}` | false | — | Project-relative linear ORM (occlusion, roughness, metallic) PNG path. |

### `texture_roughness`

Height response

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Roughness at zero elevation. |
| `from_height` | `{"kind":"number","unit":"none","min":-1,"max":1,"integer":false}` | true | `0` | Change across the height interval. |

### `time_key`

Cyclic time key

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | `{"kind":"tag"}` | false | — | Stable stage identifier. |
| `duration` | `{"kind":"number","unit":"second","min":0.001,"max":86400000}` | false | — | Time to the next key in seconds. |
| `interpolation` | `{"kind":"enum","values":["linear","hold"]}` | false | — | Progress within the half-open interval. |
| `emission` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Lamp and window emission. |
| `daylight` | `{"kind":"bool"}` | false | — | Enable daylight schedules. |
| `elevation` | `{"kind":"number","unit":"degree","min":-90,"max":90}` | false | — | Solar elevation. |
| `azimuth` | `{"kind":"number","unit":"degree","min":0,"max":360}` | false | — | Solar azimuth. |
| `zenith` | `{"kind":"color"}` | false | — | Zenith. |
| `horizon` | `{"kind":"color"}` | false | — | Horizon. |
| `fog_color` | `{"kind":"color"}` | false | — | Fog. |
| `fog_density` | `{"kind":"number","unit":"none","min":0}` | false | — | Fog density. |
| `ambient` | `{"kind":"vec3","unit":"none"}` | false | — | Ambient RGB. |
| `weather_tint` | `{"kind":"vec3","unit":"none"}` | false | — | Weather RGB. |
| `particle_tint` | `{"kind":"vec3","unit":"none"}` | false | — | Particle RGB. |
| `sun_key` | `{"kind":"vec3","unit":"none"}` | false | — | Direct RGB. |
| `sky_bounce` | `{"kind":"vec3","unit":"none"}` | false | — | Sky bounce RGB. |
| `ground_bounce` | `{"kind":"color"}` | false | — | Ground bounce. |
| `sun_lux` | `{"kind":"number","unit":"none","min":0}` | false | — | Direct normal sun illuminance in lux. |
| `moon_lux` | `{"kind":"number","unit":"none","min":0}` | false | — | Moon illuminance in lux. |
| `sky_cd_m2` | `{"kind":"number","unit":"none","min":0}` | false | — | Mean sky luminance in cd/m² excluding discs. |
| `ev100` | `{"kind":"number","unit":"none","min":-8,"max":18}` | false | — | Reference EV100. |
| `min_ev100` | `{"kind":"number","unit":"none","min":-8,"max":18}` | false | — | Minimum adapted EV100. |
| `max_ev100` | `{"kind":"number","unit":"none","min":-8,"max":18}` | false | — | Maximum adapted EV100. |

### `trim_accent`

Facade detail

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `pipe_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `pipe_bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sconce_frame_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sconce_glow_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `vent_frame_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `vent_grille_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_canopy`

Eave treatment

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `style` | `{"kind":"enum","values":["bracketed_eave","flat_cantilever","armored_visor","arch_hood","none"]}` | false | — | Construction method. |
| `roof_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `trim_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `projection` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |

### `trim_crown`

Roofline

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `eave_style` | `{"kind":"enum","values":["rafter_tails","dentil_course","sleek_fascia","armored_eave"]}` | false | — | Construction method. |
| `ridge_beam_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `finial_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `eave_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `parapet_style` | `{"kind":"enum","values":["none","stepped_coping","sleek_coping","armored_coping"]}` | false | — | Construction method. |
| `coping_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `coping_accent_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_frame`

Facade frame

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `always_corner_pilasters` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `pilaster_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `primary_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_style` | `{"kind":"enum","values":["tie_beam_cap","conduit_seam","gusset_collar","anodized_reveal"]}` | false | — | Construction method. |
| `shoe_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `capital_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `belt_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `belt_height` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `belt_tile` | `{"kind":"tag"}` | false | — | Surface role. |

### `trim_opening`

Window border

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `pane_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `pane_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `header_style` | `{"kind":"enum","values":["keystone_arch","cornice_hood","beveled_frame","timber_lintel"]}` | false | — | Construction method. |
| `header_accent` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `jamb_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `header_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `sill_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `recess_depth` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |
| `jamb_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `header_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `keystone_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `sill_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `mullion_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `arch_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `window_accent` | `{"kind":"enum","values":["flower_box","brise_soleil","diagnostic_trim","shutter_bracket","none"]}` | false | — | Construction method. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `section` | `{"kind":"list","maxItems":2,"of":{"kind":"vec2","unit":"none"}}` | false | — | Two successive depth offsets and elevations above the opening. |

### `trim_plinth`

Wall base

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `style` | `{"kind":"enum","values":["stepped_masonry","shadow_reveal","armored_skirt"]}` | false | — | Construction method. |
| `tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `cap_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `reveal_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `size` | `{"kind":"vec2","unit":"none","min":0,"max":96}` | false | — | Depth and height in sixteenths. |
| `cap_height` | `{"kind":"number","unit":"none","min":0,"max":96}` | false | — | Extent in sixteenths. |

### `trim_profile`

Facade details

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `arch` | `{"kind":"tag"}` | false | — | Lookup key. |
| `family` | `{"kind":"tag"}` | false | — | Descriptive grouping. |
| `timber_frame` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `warm_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `primary_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `bracket_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `corbel_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `arch_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `belt_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `accent_tile` | `{"kind":"tag"}` | true | — | Surface role. |
| `accent_layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | false | — | Render layer. |
| `mullion_tile` | `{"kind":"tag"}` | false | — | Surface role. |
| `show_flower_box` | `{"kind":"bool"}` | false | — | Enable this detail. |
| `plinth` | `{"kind":"record","schema":"trim_plinth"}` | false | — | Facade plinth. |
| `frame` | `{"kind":"record","schema":"trim_frame"}` | false | — | Facade frame. |
| `opening` | `{"kind":"record","schema":"trim_opening"}` | false | — | Facade opening. |
| `canopy` | `{"kind":"record","schema":"trim_canopy"}` | false | — | Facade canopy. |
| `crown` | `{"kind":"record","schema":"trim_crown"}` | false | — | Facade crown. |
| `details` | `{"kind":"record","schema":"trim_accent"}` | false | — | Facade accent. |

### `vehicle`

Flying vehicle

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `model` | `{"kind":"asset"}` | false | — | Model reference. |
| `speed` | `{"kind":"number","unit":"none","min":0.01,"max":100}` | false | — | Metres per second. |
| `flight_clearance` | `{"kind":"expression"}` | false | — | Height above obstacles in b or m. Vehicles fly. |

### `verge`

verge { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `width` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | false | — | Width of the planted strip on each side. |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the strip. |

### `vfx_palette`

Colors

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `core` | `{"kind":"color"}` | false | — | Core colour. |
| `mid` | `{"kind":"color"}` | false | — | Middle colour. |
| `edge` | `{"kind":"color"}` | false | — | Outer colour. |
| `smoke` | `{"kind":"color"}` | false | — | Smoke colour. |

### `vignette`

Station setting

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `audio` | `{"kind":"record","schema":"vignette_audio"}` | true | — | Sound at the station. |
| `contact_shade` | `{"kind":"bool"}` | true | `false` | Shade every part at its support. |
| `parts` | `{"kind":"list","of":{"kind":"record","schema":"vignette_part"},"maxItems":64}` | false | — | Local geometry in draw order. |

### `vignette_audio`

Station sound

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `cue` | `{"kind":"enum","values":["clock_tick","water_drip","chime","tech_hum","fire_loop","hearth_crackle"]}` | false | — | Sound cue. |
| `radius` | `{"kind":"number","unit":"none","min":0,"max":32767}` | false | — | Range in blocks. |
| `gain_db` | `{"kind":"number","unit":"none","min":-96,"max":0}` | false | — | Gain in decibels. |

### `vignette_part`

Local detail

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `name` | `{"kind":"tag"}` | false | — | Detail name. |
| `from` | `{"kind":"vec3","unit":"none"}` | false | — | Lower corner. |
| `to` | `{"kind":"vec3","unit":"none"}` | false | — | Upper corner. |
| `surface` | `{"kind":"tag"}` | true | — | Fixed surface. |
| `role` | `{"kind":"enum","values":["wood","dark_wood","trim","metal","stone","fabric","highlight_tile"]}` | true | — | Furniture palette role. |
| `layer` | `{"kind":"enum","values":["opaque","emissive","translucent","cutout"]}` | true | — | Render pass. |
| `tint` | `{"kind":"color"}` | true | — | Fixed tint. |
| `glow` | `{"kind":"enum","values":["fixture_tint","ember_core","fire_tint"]}` | true | — | Mood tint. |

### `volume`

Ordered density operation in a terrain.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `start` | `{"kind":"tag"}` | true | — | Required sweep entrance, a named mouth, sweep endpoint or place.socket. When written, needs end. |
| `end` | `{"kind":"tag"}` | true | — | Required sweep exit, a named mouth, sweep endpoint or place.socket. When written, needs start. |
| `lanes` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":16}` | true | — | Clear route width in whole cells. When written, needs start. |
| `clearance` | `{"kind":"number","unit":"block","min":2,"max":16383}` | true | — | Required common headroom over steps. When written, needs start. |
| `outward` | `{"kind":"enum","values":["north","south","east","west"]}` | true | — | Normal of the opening on a rectangular cut. |
| `op` | `{"kind":"enum","values":["union","intersection","subtract","protect","fill"]}` | false | — | Apply in written order. Protected solids survive all cuts. |
| `preset` | `{"kind":"tag"}` | true | — | Explicit preset from the selected water module. |
| `body` | `{"kind":"enum","values":["river","stream","lake","pond","ocean","waterfall","fountain","canal"]}` | true | — | Water profile kind for a bounded fill. |
| `outlet` | `{"kind":"tag"}` | true | — | Adjacent receiving fill or open at the terrain boundary. |
| `effect` | `{"kind":"tag"}` | true | — | Contact effect identifier for the host. |
| `material` | `{"kind":"tag"}` | true | — | Emissive material of the fill. |
| `shape` | `{"kind":"enum","values":["box","sweep","chamber","shaft","dome","landing"]}` | true | — | Bounded shape. Defaults to a box. |
| `axis_x` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | X coordinates from the domain centre. |
| `axis_z` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-65536,"max":65536},"maxItems":9007199254740991}` | true | — | Z coordinates from the domain centre. |
| `width` | `{"kind":"list","of":{"kind":"number","unit":"block","min":1,"max":65536},"maxItems":9007199254740991}` | true | — | Sweep radius. |
| `floor` | `{"kind":"list","of":{"kind":"number","unit":"block","min":-16383,"max":16383},"maxItems":9007199254740991}` | true | — | Elevation of the route floor. |
| `headroom` | `{"kind":"list","of":{"kind":"number","unit":"block","min":1,"max":32767},"maxItems":9007199254740991}` | true | — | Height of the cut above the floor. |
| `depth` | `{"kind":"list","of":{"kind":"number","unit":"block","min":0,"max":32767},"maxItems":9007199254740991}` | true | — | Incision from the rim to the floor. |
| `bank` | `{"kind":"list","of":{"kind":"number","unit":"plain","min":0,"max":1},"maxItems":9007199254740991}` | true | — | Fraction of the radius occupied by the bank. When written, needs depth. |
| `falloff` | `{"kind":"list","of":{"kind":"number","unit":"plain","min":0,"max":16},"maxItems":9007199254740991}` | true | — | Exponent of the bank profile. When written, needs bank. |
| `fade` | `{"kind":"number","unit":"block","min":1,"max":65536}` | true | — | Distance over which the incision tapers at both ends. When written, needs depth. |
| `lining` | `{"kind":"number","unit":"block","min":0.5,"max":16383}` | true | — | Thickness of the solid shell outside a sweep. |
| `low` | `{"kind":"vec3","unit":"block"}` | false | — | Inclusive lower corner in terrain blocks. |
| `high` | `{"kind":"vec3","unit":"block"}` | false | — | Exclusive upper corner in terrain blocks. |
| `noise` | `{"kind":"number","unit":"block","min":0,"max":16384}` | true | — | Amplitude of signed three-dimensional noise in blocks. When written, needs period. |
| `period` | `{"kind":"number","unit":"block","min":1,"max":1024}` | true | — | Noise lattice spacing in whole blocks. When written, needs noise. |

### `wall_decor`

Wall fixtures

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `loft_access` | `{"kind":"bool"}` | true | — | Provide a ladder on the north wall. |
| `wall_hooks` | `{"kind":"bool"}` | true | — | Fit utility hooks on free walls. |
| `hanging_rail` | `{"kind":"bool"}` | true | — | Mount a rail on free walls. |
| `focal_art` | `{"kind":"bool"}` | true | — | Allow framed wall art. |
| `wall_lighting` | `{"kind":"bool"}` | true | — | Prioritize wall lights over ornaments. |

### `water_preset`

Water

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `derive` | `{"kind":"list","of":{"kind":"enum","values":["river","stream","lake","pond","ocean","waterfall","fountain","canal"]},"maxItems":8}` | true | `[]` | Kinds of water body that take this preset when the world names none. |
| `extinction_r` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction r. |
| `extinction_g` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction g. |
| `extinction_b` | `{"kind":"number","unit":"ratio"}` | false | — | Extinction b. |
| `scatter_r` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter r. |
| `scatter_g` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter g. |
| `scatter_b` | `{"kind":"number","unit":"ratio"}` | false | — | Scatter b. |
| `min_surface_alpha` | `{"kind":"number","unit":"ratio"}` | false | — | Min surface alpha. |
| `ggx_roughness` | `{"kind":"number","unit":"ratio"}` | false | — | Ggx roughness. |
| `toksvig_dist_m` | `{"kind":"number","unit":"ratio"}` | false | — | Toksvig dist m. |
| `toksvig_roughness_gain` | `{"kind":"number","unit":"ratio"}` | false | — | Toksvig roughness gain. |
| `refraction_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Refraction strength. |
| `caustic_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Caustic strength. |
| `foam_style` | `{"kind":"enum","values":["none","contact","surf","rapids"]}` | false | — | Foam style. |
| `foam_strength` | `{"kind":"number","unit":"ratio"}` | false | — | Foam strength. |
| `foam_band_width_m` | `{"kind":"number","unit":"ratio"}` | false | — | Foam band width m. |
| `foam_persistence_s` | `{"kind":"number","unit":"ratio"}` | false | — | Foam persistence s. |
| `wave_length_m` | `{"kind":"number","unit":"ratio","min":0.1,"max":1000}` | false | — | Length of the longest swell, metres. |
| `wave_amplitude_m` | `{"kind":"number","unit":"ratio","min":0,"max":3}` | false | — | Height of the swells above still water, metres. |
| `wave_steepness` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Steepness of the swells; 1 folds their crests. |
| `ripple_slope` | `{"kind":"number","unit":"ratio","min":0,"max":1}` | false | — | Slope of the small ripples on the swell. |
| `flow_speed_m_s` | `{"kind":"number","unit":"ratio","min":0,"max":10}` | false | — | Drift of the surface along the current, m/s. |
| `clarity` | `{"kind":"number","unit":"ratio"}` | false | — | Clarity. |
| `foam_r` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear red. |
| `foam_g` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear green. |
| `foam_b` | `{"kind":"number","unit":"ratio"}` | false | — | Foam colour, linear blue. |
| `god_rays` | `{"kind":"number","unit":"ratio","min":0,"max":2}` | false | — | Strength of light shafts seen under water. |
| `shore_extinction_r` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction r. |
| `shore_extinction_g` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction g. |
| `shore_extinction_b` | `{"kind":"number","unit":"ratio"}` | true | — | Shore extinction b. |

### `waterfront`

waterfront { } in an export street.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `surface` | `{"kind":"ref","target":"export"}` | false | — | Surface of the quay between the street and the water. |
| `wall` | `{"kind":"ref","target":"export"}` | false | — | Surface of the wall face that goes down into the water. |
| `coping` | `{"kind":"ref","target":"export"}` | false | — | Surface of the stones along the edge at the water. |
| `reach` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":64}` | false | — | Farthest water from the street that the quay is built out to. |
| `steps` | `{"kind":"number","integer":true,"unit":"block","min":1,"max":16}` | true | — | Width of the water stair beside each thing that berths along the street. |

### `weather_preset`

Climate response

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Weather selection tags. |
| `label` | `{"kind":"tag"}` | false | — | Profile label. |
| `climates` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | false | — | Applicable climates. |
| `fog` | `{"kind":"number","unit":"none","min":0}` | false | — | Fog multiplier. |
| `wind` | `{"kind":"number","unit":"none","min":0}` | false | — | Wind speed. |
| `cloud` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Cloud cover. |
| `precipitation` | `{"kind":"enum","values":["none","rain","snow","ash"]}` | false | — | Particle simulation mode. |
| `intensity` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Precipitation intensity. |
| `wetness` | `{"kind":"number","unit":"none","min":0,"max":1}` | false | — | Liquid wetting target. |
| `puddle_level` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Standing puddle level target in [0, 1]. |
| `ripple_rate` | `{"kind":"number","unit":"none","min":0}` | true | — | Surface rain ripple frequency in Hz. |
| `effect` | `{"kind":"tag"}` | true | — | Precipitation effect. |
| `impact` | `{"kind":"tag"}` | true | — | Impact effect. |

### `weather_response`

Surface weather mask and signed response

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `channel` | `{"kind":"enum","values":["moss","grime","damp","dust","none"]}` | false | — | Weather mask channel. |
| `rgb` | `{"kind":"list","of":{"kind":"number","unit":"none","min":-1,"max":1},"minItems":3,"maxItems":3}` | false | — | Relative linear RGB change at full coverage. |
| `roughness` | `{"kind":"number","unit":"none","min":-1,"max":1}` | false | — | Additive roughness change at full coverage. |

### `world`

The world itself: seed, block size, sky and sound. Each side of a 64m tile must fit a whole number of 16-block bricks. Use a block size such as 0.5m, 1m, 2m or 4m.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `seed` | `{"kind":"number","integer":true,"unit":"plain","min":0,"max":2147483647}` | false | — | Non-negative integer that makes terrain, placement, and ids reproducible. |
| `block` | `{"kind":"number","unit":"metre","min":0,"max":64}` | false | — | Side length of one voxel block in metres. |
| `quality` | `{"kind":"ref","target":"export"}` | true | — | Named rendering profile and optional art policy. |
| `look` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export for sky, sun, fog, clouds, and weather. |
| `audio` | `{"kind":"ref","target":"export"}` | true | — | Optional pack export for ambient sound. |
| `water` | `{"kind":"tag"}` | true | — | Alias of an imported water module; its presets and derive rules replace the default ones. |
| `eye_above` | `{"kind":"number","unit":"metre","min":0}` | true | — | Greatest height of a camera over the ground or water under it; a build needs it. When written, needs travel. |
| `travel` | `{"kind":"vec2","unit":"metre","min":0,"max":65536}` | true | — | Width and depth (w, d) about the terrain centre that cameras move in; a build needs it. When written, needs projection_scale. |
| `projection_scale` | `{"kind":"number","unit":"plain","min":0}` | true | — | Greatest pixels per unit at unit depth, rows / (2 tan(vertical fov / 2)); a build needs it. When written, needs eye_above. |

### `world_fixture`

Fixture model and its light

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `asset` | `{"kind":"asset"}` | false | — | Placed model. |
| `light` | `{"kind":"record","schema":"fixture_light"}` | true | — | Point light. |

### `world_timeline`

Repeating time keys

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `keys` | `{"kind":"list","of":{"kind":"record","schema":"time_key"},"minItems":1,"maxItems":256}` | false | — | Ordered cyclic time keys. |

### `zone`

A district of a terrain. Set at and frame together so the zone origin has an explicit coordinate space. civic names a plaza of the zone itself.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `on` | `{"kind":"ref","target":"local"}` | false | — | Local terrain block that hosts this zone. |
| `scale` | `{"kind":"enum","values":["small","medium","large"]}` | false | — | Zone size class; central needs medium+. |
| `density` | `{"kind":"ref","target":"export"}` | false | — | Pack curve of the share of street frontage that is built on, by distance along the streets. |
| `civic` | `{"kind":"ref","target":"local"}` | true | — | Plaza of the zone that the density curve is measured from, by distance along the streets; required with a plaza block in the zone. |
| `loops` | `{"kind":"number","unit":"plain","min":0,"max":1}` | true | — | Share of street ends that join another street, 0 for none; required with a path block in the zone. |
| `walk_width` | `{"kind":"number","integer":true,"unit":"plain","min":1,"max":16}` | true | — | Width in whole blocks of the walk to each door; required with a place block in the zone. |
| `walk_surface` | `{"kind":"ref","target":"export"}` | true | — | Pack surface of the walk to each door; required with a place block in the zone. |
| `size` | `{"kind":"vec2","unit":"block","min":0,"max":65536}` | true | — | Optional width and depth (w, d); omit size and at to cover the terrain. |
| `at` | `{"kind":"vec2","unit":"block","min":-32768,"max":32768}` | true | — | Optional 2D zone center (x, z) in blocks or metres; requires frame. |
| `frame` | `{"kind":"enum","values":["terrain","world"]}` | true | — | Coordinate space for zone at (terrain or world). |

<!-- ashfox:schema:end -->
