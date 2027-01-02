# Model texture specification

A concrete surface owns its texture and material. Its charts define an inferred
contract unless the surface names a shared contract. Masked charts infer binary
coverage. Other charts default to opaque. See [reusable chart styles](../guides/models.md#reuse-a-chart-style)
for inheritance, paint tones and pattern replacement. Blotch patterns default
to one texel per axis and phase zero.

## Contract and implementation

| Scope                              | Declaration                                  | Requirement                                                     |
| ---------------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| `resource Skin : surface_contract` | `chart name { layout = box; coverage = …; }` | Optional `size`; omitted sizes are inferred from bound geometry |
| Contract                           | `material = opaque;`                         | `opaque`, `cutout` or `double`                                  |
| `surface red: Skin`                | `material = opaque;`                         | Must implement the contract's material                          |
| Surface                            | `texture atlas { … }`                        | One explicit texture recipe                                     |

Use a concrete [complete model surface](model.md#complete-source) as a starting
point. Widths, heights and origins can consume [design values](values.md).
A contract's chart names, coverage and material are checked when the surface is
bound; matching spelling alone does not make distinct contracts equal.

## Texture recipe fields

| Statement                                                                                                                                                             | Meaning                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atlas = (16px, 8px);`                                                                                                                                                | Optional texture dimensions in whole texels, from 1 to 4,096 per axis. Omit for deterministic auto-packing.                                                                                                                                                                   |
| `density = 2;`                                                                                                                                                        | Optional atlas PPU multiplier (`1`, `2`, or `4`; defaults to `1`, `2` recommended for `creature`/`prop`)                                                                                                                                                                      |
| `render_mode = emissive;`                                                                                                                                             | Optional surface shading (`default` or `emissive` for glowing solids that still reflect light)                                                                                                                                                                                |
| `emission_only = 12;`                                                                                                                                                 | Use in place of `render_mode` for flames. Three.js and Bevy multiply the linear RGB texel by this positive integer before tone mapping, without reflected light. When the fixture is off, these faces disappear from color, depth and shadows. Lamp power stays unchanged.    |
| `background = shade;`                                                                                                                                                 | Palette role of the ground; where charts are packed, ground colour repeats the nearest used pixel                                                                                                                                                                             |
| `background_alpha = 255;`                                                                                                                                             | Integer alpha in `[0,255]`                                                                                                                                                                                                                                                    |
| `palette { shade = #2e2420; coat = ramp(#c94f2a, ramps.warm); }`                                                                                                      | Use a single colour, a three-stop tuple or an imported OKLCH profile. The middle stop preserves the base colour. `import "std/core/palette/ramps" as ramps;`                                                                                                                  |
| `chart body { layout = box; fill = coat; }`                                                                                                                           | Chart recipe; omit `at` to auto-pack, optionally set `grain` to a [grain resource](#grain-resources) or `none`                                                                                                                                                                |
| `material opaque { roughness = 0.72; metallic = 0.15; }` / `chart body { layout = box; fill = coat; roughness = 0.25; metallic = 0.92; roughness_variation = 0.08; }` | Optional PBR parameters: `roughness` (`0..1`, default `0.88`), `metallic` (`0..1`, default `0.0`), `roughness_variation` (`0..0.3`). Uniform surfaces emit scalar glTF factors only; mixed PBR synthesizes one shared MetallicRoughness+AO PNG per atlas (0 extra draw calls) |
| `grain grains.clustered { seed = 23; }`                                                                                                                               | Optional texture-level default grain: a resource or `none` (`seed` optional; `none` when omitted)                                                                                                                                                                             |
| `tone voxel\|painterly;`                                                                                                                                              | Optional shading mode for `render_mode = emissive` textures (`voxel` directional flat tones or `painterly` gentle form-following contour gradient); lit textures ignore it because the engine shades each face from its normal                                                |
| `stamp eye { size = (2px, 2px); rect shade { at = (0px, 0px); size = (2px, 1px); fill = shade; } dot shade_2 { at = (0px, 1px); fill = shade; } }`                    | Reusable layered stamp                                                                                                                                                                                                                                                        |

In a `surface_texture` or `leaf_cluster`, use `profile = ramps.cool; ramp = [#88aabb];` for three stops. Reference a local `ramp_profile` by name or qualify it with its import alias.

Geometry references the required surface port and chart with
`surface = skin.body;`. A cube or plane requires exactly one such binding.
When chart dimensions are explicit on the contract, a box with `(w, h, d)` must
match `(2*w + 2*d, h + d)`. When dimensions and origins are omitted, the compiler
infers exact chart nets from geometry and packs them deterministically.

`opaque` coverage requires opaque pixels; `binary` permits transparent/opaque
coverage; `optional` relaxes required coverage. Choose material and coverage
together. `cutout` and `double` are explicit material choices, not aliases for
arbitrary fractional-alpha blending.

A chart inherits its finish from its style or texture. Its name has no effect. Authored `metallic` and `roughness` values are preserved as written.

Use a unique `paint_key` on each chart to keep atlas placement, grain and paint detail IDs stable when renaming a model or chart. For example, `chart frame:enamel { paint_key=vehicle__panel; }` keeps the paint ID `vehicle:panel`. Two underscores separate namespace segments. Without a key, the order of first geometry use supplies the identity. Renaming the chart preserves it. Use explicit keys when reordering parts.

## Grain resources

A grain resource declares how a surface varies within its ramps and how that relief
catches light. Charts, faces, styles and textures name it like any other resource.
`std/model/grain` supplies `clustered`, `soft`, `fur`, `wood`, `cloth` and `brushed`:
`import "std/model/grain" as grains;`, then `grain = grains.brushed;`. A module of
your own declares looks under its own names:

```ashfox
ashfox 1
module finishes {
  export resource scuffed : grain {
    tone bands { cell = (5, 1, 1); salt = 7; cut = 0.18; }
    relief fibers { axis = v; }
    normal_strength = 0.3;
  }
}
```

| Part                                        | Fields                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `tone cluster`                              | `cell` and `mid_cell`, `vec3` of 1–64 texels; `mid_cell` sizes the patches on middle-tone texels                                |
| `tone blur`                                 | `radius` (`vec3` of 0–2 texels), `salt`, `cut` (0–1); a longer axis streaks the noise along it                                  |
| `tone bands`                                | `cell` (`vec3` of 1–64 texels), `salt`, `cut` (0–0.5), optional `checker`; unequal axes give direction                          |
| `relief fbm`, `voronoi`, `strata`, `fibers` | optional `scale` (1–64, default 1) and `axis` (`u`, `v` or `both`, default `u`). Only `fbm` accepts `octaves` (1–4, default 3). |
| `normal_strength`                           | 0–1, default 0; a chart or material value overrides it                                                                          |

Each part is optional and `salt` picks the noise stream. Without a tone no ramp step
changes. Without a relief, `roughness_variation` samples `fbm` at scale 3 with 2
octaves. `none` is the surface that declares nothing. A surface without PBR values is
a matte dielectric (`roughness` 0.89, `metallic` 0).

## Faces, patterns and coverage

Box chart faces use `north`, `south`, `east`, `west`, `up`, `down`.
Inside a `face <dir> { ... }` scope you can override `fill = <role>;`, mirror
another face horizontally via `mirror = <other-dir>;`, or set `grain` to a grain resource or `none`.
Face-local stamp coordinates start at that face's top-left, rather than the
atlas origin.

A chart or face supports five deterministic patterns:

| Pattern            | Required & optional properties                                                              | Purpose                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `pattern blotch`   | `paint`, `scale` (`vec3<texel>` 1–128), `density` (`ratio` 0–1), `phase`                    | Organic spotted fur/stone clusters                                                |
| `pattern gradient` | `to`, `axis` (`u\|v\|x\|y\|z`), optional `from`, `space` (`local\|model`), `soft` (`ratio`) | Organic 2px-clustered contour transition (belly/dorsal/model-wide shading)        |
| `pattern border`   | `paint`, optional `width` (`1px`–`16px`), `edges` (`all\|top\|bottom\|sides`)               | Trim, belts, armor outlines, wood frames                                          |
| `pattern stripe`   | `paint`, `axis` (`u\|v\|x\|y\|z`), `period`, optional `width`, `phase`                      | Feathers, ribs, fur striping, planks                                              |
| `pattern edge`     | `paint`, optional `width`, `mode` (`highlight\|darken`)                                     | Subtle directional top/left rim or crevice edge tint across painted chart regions |
| `pattern ao`       | optional `strength` (`ratio` 0–1), `radius` (`unit` or `texel` <= 16)                       | 3D contact ambient occlusion from adjacent geometry                               |

`blotch`, `gradient`, `border`, `stripe`, and `edge` patterns must precede `stamp`
placement. `ao` accumulates pure-CPU 3D crease occlusion. Lit textures carry it
only in the ORM map's occlusion channel; unlit (`emissive`) textures bake it into
base colour with `tone` before `grain`.

Use a `mask` on a flat chart. A `binary` contract requires one, `optional`
permits one and `opaque` forbids one. Coordinates are contract texels.
Density changes the spacing of sample centres. A sample is inside a shape
when its signed distance is zero or negative.

```text
chart mane { layout = flat;
  mask {
    capsule lock { from = (3px, 1px); to = (8px, 11px); radius = 2px; mirror = x; }
    rect trim { mode = subtract; at = (0px, 10px); size = (12px, 2px); }
  }
}
```

Use `rect` (optional `radius` and `chamfer`), `ellipse`, `circle`, `capsule`,
`polygon`, `arc`, `ring`, `star`, `line` or `path` (three or four Bézier
control points and a thickness). Each named shape applies in order with
`mode = add` by default, or `subtract` or `intersect`. A shape can include
`repeat { count = 3; step = (2px, 0px); }`. The count includes the original.
`mirror = x` or `mirror = y` reflects the group across the chart centre.
Every shape and the final mask must cover at least one sample.

To share a mask, declare `export resource Crest : mask { … }` inside a module, import it
as `plumes` and write `mask = plumes.Crest;` inside the chart.

## Stamps

Define a stamp once inside the texture recipe. Place it inside a face for a
box chart, or directly inside a flat chart. Give each stamp a positive integral `size` in px (at most 16,384 texels). Name each shape and set `fill` to a palette role. Shapes use chart mask coordinates and paint in source order. Unpainted texels remain transparent. A `dot` paints one texel at integral `at` coordinates. A subtract layer clears covered texels and an intersect layer keeps existing paint inside its shape.

A module can declare `export resource glint : stamp { params { ink = color; } size = (1px, 1px); dot light { at = (0px, 0px); fill = ink; } }`. After importing the module as `face`, bind palette roles in parameter order inside the texture with `stamp highlight = face.glint(white);`.

Fragment inside the same texture recipe:

```text
stamp eye { size = (3px, 3px); rect outline { at = (0px, 0px); size = (3px, 1px); mirror = y; fill = outline; } dot outline_2 { at = (0px, 1px); fill = outline; } rect iris { at = (1px, 1px); size = (2px, 1px); fill = iris; } }
chart head { layout = box;
  fill = coat;
  grain = none;
  face west { stamp eye { anchor = top_left; offset = (1px, 2px); } }
  face east { mirror = west; }
}
```

| Placement property | Allowed value / semantics                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| `at`               | Explicit `vec2<texel>` placement; use instead of anchor/offset                                                  |
| `anchor`           | `top_left`, `top`, `top_right`, `left`, `center`, `right`, `bottom_left`, `bottom`, `bottom_right`              |
| `offset`           | Required with an anchor; signed texel offset, right/down positive                                               |
| `flip`             | `none` (default), `x`, `y`, `xy`; reflects contents within the stamp rectangle                                  |
| `protect`          | `true` (default, protects stamped cells), `false` (allows tone/grain modulation), or nonnegative `texel` margin |

Placement never scales the stamp. The complete stamp and protection rectangle
must fit the face. Center placement that falls on half a texel fails rather than
rounding. A flip changes contents, not placement. Later explicit stamps can still
overpaint protected pixels.

## Colour channels

A palette role declared with `channel` takes a colour per instance at run time:

```text
palette { shirt = channel(ramp(#c94f2a, ramps.warm)); trim = channel(#c94f2a); }
```

The role name is the channel name, and every paint that names the role belongs to
it. Two roles with the same default stay two channels, and roles without `channel`
are fixed. Surfaces of one model that declare the same name share the channel, so
their defaults must match. A model holds at most 51 channels. A new colour keeps
the authored shade steps in OKLCH, and the default keeps the authored colours
exactly.

In Three.js, an actor and each crowd member have `colors`:
`actor.colors.set({ shirt: '#2a6fc9' })`, `crowd.colors(3).reset()`. In Bevy, the
`AshfoxColors` component appears on the model root once the model is there:
`colors.set(&[("shirt", "#2a6fc9")])?`. An update with an unknown name or a value
other than `#rrggbb` changes nothing. A colour reaches every attached piece that
has the name, and does not depend on pose, expression or tier. Instances with
different colours share geometry, materials and textures. Bevy crowd batches draw
the authored colours.

## Surface effects

A reusable surface can declare effects in its material block. Supply plain numbers in the order shown. Tints use linear sRGB. Decode each sRGB component c as c / 12.92 up to 0.04045 and ((c + 0.055) / 1.055) raised to 2.4 above it.

Use one tuple for defaults. For a track, follow it with tuples of absolute seconds and controls. Times must be nonnegative and strictly increasing. Defaults hold until the first key. Values interpolate linearly between keys, except that masks step. The last key holds. A dissolve threshold of one hides every texel. The pulse peaks at phase zero. Scroll wraps inside the selected face. Emission-only surfaces cannot bind effects.

```text
material opaque {
  hit_flash = ((1, 0.4, 0, 0), (0, 1, 0.4, 0, 1), (0.3, 1, 0.4, 0, 0));
  uv_scroll = (0.25, 0);
}
```

<!-- ashfox:effects:start -->

| Slot             | Control      | Range  | Neutral | Unit                                 |
| ---------------- | ------------ | ------ | ------- | ------------------------------------ |
| `dissolve`       | `threshold`  | 0–1    | 0       | ratio                                |
| `dissolve`       | `edge_width` | 0–1    | 0       | ratio                                |
| `dissolve`       | `red`        | 0–1    | 0       | linear                               |
| `dissolve`       | `green`      | 0–1    | 0       | linear                               |
| `dissolve`       | `blue`       | 0–1    | 0       | linear                               |
| `dissolve`       | `mask`       | 0–2    | 0       | 0 noise, 1 alpha, 2 linear luminance |
| `hit_flash`      | `red`        | 0–1    | 0       | linear                               |
| `hit_flash`      | `green`      | 0–1    | 0       | linear                               |
| `hit_flash`      | `blue`       | 0–1    | 0       | linear                               |
| `hit_flash`      | `mix`        | 0–1    | 0       | ratio                                |
| `outline`        | `width`      | 0–16   | 0       | screen px                            |
| `outline`        | `red`        | 0–1    | 0       | linear                               |
| `outline`        | `green`      | 0–1    | 0       | linear                               |
| `outline`        | `blue`       | 0–1    | 0       | linear                               |
| `fresnel`        | `exponent`   | 0–64   | 0       | power (0 off)                        |
| `fresnel`        | `red`        | 0–1    | 0       | linear                               |
| `fresnel`        | `green`      | 0–1    | 0       | linear                               |
| `fresnel`        | `blue`       | 0–1    | 0       | linear                               |
| `uv_scroll`      | `u`          | -64–64 | 0       | tiles/s                              |
| `uv_scroll`      | `v`          | -64–64 | 0       | tiles/s                              |
| `emissive_pulse` | `intensity`  | 0–64   | 0       | linear gain                          |
| `emissive_pulse` | `frequency`  | 0–64   | 0       | Hz                                   |
| `emissive_pulse` | `phase`      | 0–1    | 0       | cycles                               |

<!-- ashfox:effects:end -->

In Three.js, call `bindAshfoxMaterialEffects(root)` on the cloned model and use `set(surface, slot, controls)` with a name from `surfaces`. In Bevy, add `MaterialEffectsPlugin` and insert the component returned by `MaterialEffects::read` on the mesh with the material extras. Use `set(MaterialControl::...)` for overrides. Call `seek(seconds)` to sample time and `reset()` to restore the preset. Call `dispose()` in Three.js or remove the Bevy component to release the binding.
