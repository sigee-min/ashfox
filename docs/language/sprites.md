# Sprite syntax reference

A native sprite source produces a deterministic square PNG (`64×64`, `128×128`, or `256×256`, with `128×128` as the default) rasterized via 4×4 supersampled analytical signed distance fields (SDF) and OKLCH material shaders. Supported profiles are `item`, `tile`, `icon`, `ui_9slice`, `crosshair`, `hud_bar`, and `decal`. See the [sprite walkthrough](../guides/sprites.md) for CPU audit, `preview inspect`, and build commands.

## Root and literal syntax

Write `ashfox 1` followed by `sprite name { … }`. Required root properties are `profile` and `canvas`; layers are named declarations in source order. Do not write generated `id`, `op`, `format`, or `layers` properties by hand. `ui_9slice` requires `slice = (left, right, top, bottom);` (in `px`; other profiles reject it), which emits a companion `<target>.sprite.json` with `{ nineSlice: { left, right, top, bottom } }`. Layer opacity `alpha` (`0..1`), shape edge `feather` (in `px`), and `clip_to` + `inset` enable interior clipping and soft compositing.

| Form          | Example                                                   |
| ------------- | --------------------------------------------------------- |
| Assignment    | `canvas = (128px, 128px);`                                |
| Nested record | `shade { form = round; light = top_left; contrast = 2; }` |
| List          | `points = [(32px, 44px), (64px, 88px), (104px, 38px)];`   |
| Empty list    | `axis = [];`                                              |
| Reference     | `material = shared.steel;`                                |

Coordinates and dimensions (`canvas`, `at`, `size`, `axis`, shape positions/radii/thickness) support subpixel floating-point `px` values. Unitless controls (`contrast`, `specular`, `amount`, `density`, `jitter`, `seed`) forbid `px` (percent `%` is supported for fractional ratios). Unquoted `snake_case` enum names and identifiers are standard.

## Layer declarations

Layer IDs are unique (`[a-z][a-z0-9_]{0,47}`) and render in source order:

| Layer                                                                                                  | Fields                                                                                                                                                                                                                                                       | Semantics                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `fill name`                                                                                            | `material`, `pattern`, optional `grain`, `alpha`                                                                                                                                                                                                             | Fill entire canvas with wrapping seamless pattern (`tile` workflows)                                                 |
| `rect`/`ellipse`/`circle`/`capsule`/`polygon`/`line`/`blade`/`arc`/`ring`/`star`/`bezier`/`patch name` | geometry fields (`radius` for `rect`/`polygon`/`capsule`/`circle`/`arc`/`ring`, `from`/`to` for `capsule`/`line`/`blade`, `rx`/`ry` for `ellipse`), `material`, `shade`, optional `grain`, `mirror`, `pattern`, `clip`, `clip_to`, `inset`, `feather`, `alpha` | Rasterize 4×4 supersampled analytical SDF primitive directly                                                         |
| `part name`                                                                                            | `mask`, `material`, `at`, `shade`, optional `grain`, `mirror`, `pattern`, `clip_to`, `inset`, `alpha`                                                                                                                                                        | Shade a reusable analytical compound `export resource name : mask`                                                                   |
| `pattern name`                                                                                         | `material`, `pattern`, optional `clip`, `clip_to`, `inset`, `alpha`                                                                                                                                                                                          | Overlay 2D surface pattern (`solid`, `gradient`, `blotch`, `stripe`, `brick`, `plank`, `voronoi`, `dither`, `crack`) |
| `outline name`                                                                                         | `mode` (`sel_out`, `dark`), `strength` (`1..3`), `inner_rim`                                                                                                                                                                                                 | Smooth distance-field silhouette outline and top-left interior rim highlight                                         |
| `erase name`                                                                                           | nested `shape` (`rect`, `ellipse`, `capsule`, `polygon`, `line`, `blade`, `arc`, `ring`, `star`, `bezier`, `patch`)                                                                                                                                          | Carve out smooth analytical interiors, notches, or holes                                                             |

On shape and pattern layers, `clip_to` takes precedence over `clip`, whether `clip` is written explicitly or uses its default. Without `clip_to`, `clip = canvas;` allows painting on transparent pixels and `clip = occupied;` scales coverage by the current canvas alpha. Shapes default to `canvas` and patterns default to `occupied`.

In a `blotch` pattern, `density = 0%;` leaves the base material visible. At `density = 100%;`, the blotch covers every pixel in the layer’s painted area, including the brightest parts of the noise field.

### Surface channels and compound masks

`export resource name : mask { size = (128px, 128px); capsule base { ... } }` builds reusable analytical silhouettes from any SDF primitive. Layers may clip cleanly inside any earlier layer's interior using `clip_to = layer_id;` and optional `inset = 3px;` without edge bleeding.

Use warm grout for the Voronoi edges so the joints stand out against the cool slate.

```ashfox
ashfox 1
sprite slab {
  export resource slate : material { ramp { mode = auto; base = #6a7078; preset = stone; } }
  export resource grout : material { ramp { mode = auto; base = #e2c795; preset = warm; } }
  profile = tile;
  canvas = (64px, 64px);
  fill base {
    material = slate;
    pattern voronoi { cells = 5; jitter = 0.6; edge_width = 1px; seed = 7; edge_material = grout; }
    grain { mode = clustered; amount = 1; seed = 3; }
  }
}
```

An `export resource name : tile` inside a sprite `module` takes `canvas` (`64×64`) and scalar `roughness`, `metallic` and `normal_strength`. World block terrain textures are synthesized mathematically at `128×128` PBR (`BaseColor`, `Normal`, `ORM`, `Height`) in the world atlas.

## Reusable declarations and OKLCH ramps

Inside a sprite or imported sprite `module`, declare `export resource name : mask`, `export resource name : material` or `export resource name : finish`. Import relative modules with `import "./shared.ashfox" as shared;`.

- `mode = auto; base = #rrggbb; preset = <preset>;` generates a 5-stop OKLCH hue-shifted ramp whose middle stop is exactly `base` (`warm`, `cool`, `metal`, `gem`, `wood`, `stone`, `organic`, `cloth`, `emissive`, `vivid`).
- `mode = explicit; colors = [#c0, #c1, #c2];` (or 5 colors) requires non-decreasing sRGB luminance and distinct endpoints. Keep shadow stops above relative luminance `0.14` to avoid crushed blacks.

## Shading and grain

- `shade`: `form` (`flat`, `round`, `bevel`, `cylinder`, `facet`), optional `finish` naming a local or imported finish. Unlit `form = flat` without a `finish` accepts only `form`. Lit shades require `light` (8 cardinal/diagonal directions, e.g. `top_left`) and `contrast` (`0..3`), accept optional `specular` (`0..2`), require `axis` (2 distinct points) on `bevel`/`cylinder` (a finish with `spine` also accepts `axis` on other forms), and accept optional `bevel_width` when the finish declares `spine`, `bevel` or `band`. The edge width is otherwise `4px` with a finish and `3px` on a plain `bevel`.
- `finish`: a list of shading numbers; anything left out stays plain. `highlight { power = 1..128; strength = 0..1; tint = 0..1; }` shapes the glint (`tint` takes it toward the surface color; plain is `20`, `0.14`, `0`). `transmission` (`0..1`) lights the grazing edge. `facet` (`0..1`) cuts the surface into eight flats around a level core of that radius on every form except `bevel`. `bevel { profile = linear | round; depth = 0..1; }` slopes the edge unless the form is a cylinder or the surface is faceted or ridged. `spine { spread = 0..1; tilt = 0..1; glint = 0..1; rim = 0..1; }` raises a ridge along a blade's spine, or along `axis`: `spread` is its half width as a fraction of the edge width, `tilt` the lean of its sides, `glint` its highlight, and `rim` rounds a `flat` form that has neither. `band { groove = 0..1; spread = 0.01..1; tone = -4..4; }` keeps shading inside the edge width and tones a line at `groove` of it.
- `std/sprite/finish` exports `metal`, `blade`, `glass`, `gem`, `emboss`, `gold` and `panel`.
- `grain`: `mode` (`none`, `clustered`, `soft`, `directional` with `axis = horizontal | vertical | diagonal`), `amount` (`0..2`), `seed` (`0..4294967295`).

## Complete reusable sprite

Draw a mask one pixel at a time with `patch mark { at = (2px, 3px); rows = [".0.", "010", ".0."]; }`. The integer origin is the top left. Supply 1–256 equal-width strings of 1–256 cells each. A dot is transparent. Digits `0` through `9` are palette indices. Set `index = 0;` to select only those cells, or omit it to select all painted cells. The layer material supplies the color.

Use `import "std/sprite/ui/badges" as badges;` and set `mask = badges.bezel;` in a `part` for a hollow rim. Import `std/sprite/ui/damage_font` as `font` for masks such as `font.digit_7`. The pack exports `font.metrics.baseline` (distance from the top) and `font.metrics.advance` (horizontal step to the next digit), both in pixels.

Save as `badge.ashfox`:

```ashfox
ashfox 1
sprite badge {
  import "std/sprite/finish" as finishes;
  preview inspect { sheet = inspect; }
  export resource gold : material { ramp { mode = auto; base = #e2ac48; preset = warm; } }
  export resource ruby : material { ramp { mode = auto; base = #d9467a; preset = emissive; } }
  export resource bronze : material { ramp { mode = auto; base = #b47448; preset = wood; } }
  profile = item;
  canvas = (128px, 128px);
  polygon shield {
    points = [(28px, 20px), (100px, 20px), (104px, 68px), (64px, 112px), (24px, 68px)];
    material = gold;
    shade { form = bevel; finish = finishes.gold; light = top_left; contrast = 3; specular = 2; axis = [(32px, 32px), (96px, 96px)]; }
    pattern gradient { axis = radial; to_material = bronze; dither = false; }
    grain { mode = clustered; amount = 1; seed = 11; }
  }
  ellipse inlay_gem {
    at = (64px, 60px); rx = 22px; ry = 26px;
    clip_to = shield; inset = 6px;
    material = ruby;
    shade { form = facet; finish = finishes.gem; light = top_left; contrast = 3; specular = 2; }
    grain { mode = soft; amount = 1; seed = 19; }
  }
  star glint_star {
    at = (54px, 48px); outer_r = 12px; inner_r = 3.5px; points = 4;
    material = ruby;
    shade { form = flat; }
    grain { mode = none; amount = 0; seed = 1; }
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
```

```sh
npx --no-install ashfox check badge.ashfox
npx --no-install ashfox render badge.ashfox --view inspect --output badge-sheet.png
npx --no-install ashfox build badge.ashfox --json
```

See `docs/showcase/assets/sprites/` (`wayfinder_dial.ashfox`, `seed_pouch.ashfox`, `reed_mat.ashfox`), built-in `"std/sprite/..."` modules (`ashfox library std list sprite`), and [workspace configuration](../guides/workspace.md) to export a collection from one project.
