# Ashfox DSL reference

The Ashfox DSL is the source format for models, pixel sprites, sounds, VFX, structures, and worlds.
This reference describes the unified `ashfox 1` language. Save source as UTF-8
`.ashfox` files. Generated GLB, PNG, WAV, NBT, and JSON files are outputs; edit
and version the source to change the asset.

On narrow screens, scroll wide reference tables horizontally to read the remaining columns. With a keyboard, focus the table’s scroll area and use the Left and Right arrows.

## Find a specification

| Reference                               | Contents                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Values and expressions](values.md)     | Lexical rules, closed types, operators, functions and design checks                            |
| [Model syntax](model.md)                | Geometry, rig, skeleton, motion, assembly and a complete animated model                        |
| [Components and sockets](components.md) | Parameters, nominal ports, concrete bindings and attachment rules                              |
| [Model textures](textures.md)           | Surface contracts, atlas charts, palettes, stamps and pixel coordinates                        |
| [Sprite syntax](sprites.md)             | Native sprite records, reusable shapes, materials, layers and validation                       |
| [Sound syntax](sounds.md)               | Literal records, source variants, field ranges and synthesis behavior                          |
| [VFX syntax](vfx.md)                    | Geometric VFX primitives, procedural textures, dissolve strips and particle emitters           |
| [Structure syntax](structures.md)       | Minecraft `.nbt` & Unity GLB buildings, palettes, prefabs, roofs and cutaway views             |
| [World syntax](worlds.md)               | Chunked voxel terrain, regions, settlements, roads, scatter rules and biome ids                |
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
| `world name { … }`                    | One chunked voxel world      | Terrain, atmosphere, regions, settlements, roads, routes, caves, landmarks, zones and scatter rules; no imports                          |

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

One imported ambient voice with spatial and temporal controls.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `sound` | `{"kind":"ref","target":"export"}` | false | — | Imported voice. |
| `gain` | `{"kind":"number","unit":"none","min":5e-324,"max":1}` | false | — | Linear gain. |
| `radius` | `{"kind":"vec2","unit":"none"}` | false | — | Inner and outer radii in metres. |
| `stages` | `{"kind":"list","of":{"kind":"enum","values":["dawn","noon","golden_hour","night","day","dusk"]},"maxItems":6}` | false | — | Active time stages. |
| `weather` | `{"kind":"vec2","unit":"none"}` | true | `[0,0]` | Rain and wind coupling. |
| `interval` | `{"kind":"vec2","unit":"second"}` | true | — | Minimum and maximum delays. Omit to loop. |

### `ambience_preset`

Layers mixed for one world ambience preset.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"ambience_layer"},"maxItems":64}` | false | — | Ordered sound layers. |

### `asset_ref`

A named model or structure imported by a standard asset module.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `source` | `{"kind":"ref","target":"import"}` | false | — | Local import alias for the asset source. |

### `asset_traits`

Placement facts declared on a model or structure.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open selection tags. |
| `mount` | `{"kind":"enum","values":["ground","wall","ceiling","surface","span"]}` | true | `"ground"` | Attachment constraint. |
| `collision` | `{"kind":"enum","values":["solid","walkable","flat","overhang","none"]}` | true | `"solid"` | Placement collision class. |
| `access` | `{"kind":"list","of":{"kind":"enum","values":["north","south","east","west"]},"maxItems":4}` | true | `[]` | Sides to keep reachable. |
| `clearance` | `{"kind":"number","unit":"metre","min":0}` | true | `0` | Free space in metres. |
| `join` | `{"kind":"enum","values":["none","run","corner"]}` | true | `"none"` | Permitted joining mode. |
| `activities` | `{"kind":"list","of":{"kind":"tag"},"maxItems":128}` | true | `[]` | Open activity tags. |

### `block`

Structure block with a surface and optional Java Edition binding.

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
| `emissive` | `{"kind":"enum","values":["soul","warm","fire","furnace","torch"]}` | true | — | Light profile. |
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

A prism in sixteenths of a block.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `from` | `{"kind":"vec3","unit":"none"}` | false | — | Minimum corner. |
| `to` | `{"kind":"vec3","unit":"none"}` | false | — | Maximum corner. |
| `surface` | `{"kind":"tag"}` | true | — | Surface override. |
| `trim` | `{"kind":"bool"}` | true | `false` | Use the surrounding trim surface. |
| `role` | `{"kind":"enum","values":["top","bottom","side","front"]}` | true | — | Face material override. |
| `layer` | `{"kind":"enum","values":["opaque","cutout","emissive"]}` | true | — | Render pass. |
| `skip_mask` | `{"kind":"number","unit":"none","integer":true,"min":0,"max":63}` | true | `0` | Hidden faces. |

### `leaf_texture`

A stamped leaf mask and periodic cluster layout.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours. |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters. |
| `relief` | `{"kind":"number","unit":"none","min":0.0001,"max":0.05,"integer":false}` | true | `0.02` | Relief in metres. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |
| `shape` | `{"kind":"enum","values":["rect","ellipse"]}` | false | — | Cell mask primitive. |
| `transform` | `{"kind":"enum","values":["none","mirror","flip","transpose"]}` | true | `"none"` | Lattice orientation. |
| `cluster_layout` | `{"kind":"list","of":{"kind":"string"},"maxItems":16}` | false | — | Square grid with 1, 2, 4, 8 or 16 rows of d, m, l, h, g, b or a dot for air. |
| `translucency` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Transmitted light fraction. |

### `surface`

A named world material and its texture and contact properties.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `finish` | `{"kind":"enum","values":["anodized_metal","architectural_concrete","brushed_metal","corrugated_steel","emissive_glass","glass","metal","plaster","polished_stone","stone","wood"]}` | true | — | Structure tile finish. |
| `relief_pattern` | `{"kind":"enum","values":["brick","none","plank","seam","tile"]}` | true | — | Structure tile relief_pattern. |
| `contact` | `{"kind":"enum","values":["foliage","glass","metal","stone","wood"]}` | true | — | Structure tile contact. |
| `bark` | `{"kind":"bool"}` | true | `false` | Let canopy shade pass through this trunk surface. |
| `tiles` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Block face identifiers bound to this surface. |
| `tags` | `{"kind":"list","of":{"kind":"tag"},"maxItems":32}` | true | `[]` | Classification tags. |
| `texture` | `{"kind":"tag"}` | false | — | Source texture. |
| `roughness` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Roughness. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Metal fraction. |
| `emissive` | `{"kind":"number","unit":"none","min":0}` | true | `0` | Emission intensity. |
| `emission_color` | `{"kind":"vec3","unit":"none"}` | true | — | Linear RGB emission tint. |
| `height` | `{"kind":"number","unit":"none","min":0,"max":1}` | true | — | Relief. |
| `variants` | `{"kind":"number","unit":"none","min":1,"max":255,"integer":true}` | true | `1` | Seeded texture choices per surface, selected by world block position. |
| `tiling` | `{"kind":"enum","values":["world","local"]}` | true | `"world"` | World repeats per metre. Local maps a single tile across the merged face. |
| `flags` | `{"kind":"record","schema":"surface_flags"}` | false | — | Interaction flags. |
| `material` | `{"kind":"enum","values":["stone","brick","cobble","plaster","wood","metal","glass","ceramic_tile","soil","foliage"]}` | true | `"stone"` | Optical class. |
| `variation` | `{"kind":"enum","values":["rot4","mirror","offset","none"]}` | true | `"none"` | Per-face variation. |
| `connect` | `{"kind":"number","unit":"none","min":0,"max":5,"integer":true}` | true | `0` | Connected edge class. |
| `side` | `{"kind":"tag"}` | true | — | Surface on vertical faces. |
| `opaque` | `{"kind":"tag"}` | true | — | Opaque replacement on full voxel faces. |
| `pane_lod` | `{"kind":"tag"}` | true | — | Treat as glazing and use this surface at coarse resolution. |
| `flip_v` | `{"kind":"bool"}` | true | `false` | Reverse vertical texture coordinates. |
| `horizon` | `{"kind":"bool"}` | true | `false` | Apply mountain tones at distance. |
| `emits_light` | `{"kind":"bool"}` | true | `false` | Emit light from a civil block. |
| `verge` | `{"kind":"enum","values":["none","curb","drain"]}` | true | `"none"` | Road edge geometry. |
| `hosts` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Biomes that allow ground cover on this surface. |
| `leaf_blocks` | `{"kind":"list","of":{"kind":"tag"},"maxItems":64}` | true | `[]` | Block names bound to this cutout canopy in tree and natural stamps. |
| `border` | `{"kind":"tag"}` | true | — | Adjacent edge material. |

### `surface_flags`

Surface behaviour independent of texture array order.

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

Seamless height, albedo and roughness recipe.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `size` | `{"kind":"number","unit":"texel","min":1,"max":512,"integer":true}` | false | — | Reference edge length. |
| `seed` | `{"kind":"number","unit":"none","min":0,"max":2147483647,"integer":true}` | false | — | Repeatable pattern seed. |
| `ramp` | `{"kind":"list","of":{"kind":"color"},"maxItems":16}` | false | — | Shadow to highlight colours. |
| `layers` | `{"kind":"list","of":{"kind":"record","schema":"texture_layer"},"maxItems":16}` | false | — | Weighted height operations. |
| `roughness` | `{"kind":"record","schema":"texture_roughness"}` | false | — | Roughness parameters. |
| `contrast` | `{"kind":"number","unit":"none","min":0.1,"max":8,"integer":false}` | true | `1` | Height contrast around the midpoint. |
| `relief` | `{"kind":"number","unit":"none","min":0.0001,"max":0.05,"integer":false}` | true | `0.02` | Relief in metres. |
| `metallic` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Metal fraction. |

### `texture_layer`

One periodic height operation.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `kernel` | `{"kind":"enum","values":["fbm","voronoi","cracks","planks","bricks","tiles","strata","speckle","fibers","bark","ripples","stripes","blotch"]}` | false | — | Periodic pattern. |
| `scale` | `{"kind":"number","unit":"none","min":1,"max":256,"integer":true}` | true | `6` | Periods per tile. |
| `octaves` | `{"kind":"number","unit":"none","min":1,"max":8,"integer":true}` | true | `3` | Noise frequency bands. |
| `amount` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `1` | Height weight. |
| `width` | `{"kind":"number","unit":"texel","min":0,"max":256,"integer":false}` | true | `1` | Line width at recipe resolution. |
| `phase` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0` | Stripe shift in periods. |
| `pattern` | `{"kind":"enum","values":["vertical","horizontal","dashed","rings"]}` | true | `"vertical"` | Stripe layout. |
| `depth` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | true | `0.5` | Joint depth. |

### `texture_roughness`

Linear roughness response to normalized height.

| Field | Type and constraints | Optional | Default | Meaning |
| --- | --- | --- | --- | --- |
| `base` | `{"kind":"number","unit":"none","min":0,"max":1,"integer":false}` | false | — | Roughness at zero elevation. |
| `from_height` | `{"kind":"number","unit":"none","min":-1,"max":1,"integer":false}` | true | `0` | Change across the height interval. |

<!-- ashfox:schema:end -->
