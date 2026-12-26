# Sprite syntax reference

A sprite produces a PNG from named planes drawn in declaration order. Every occupied cell takes one exact color from an authored ramp. Transparency has its own index, so black ink stays opaque. See [Create item sprites and tiles](../guides/sprites.md) for review and delivery.

## Canvas and profile

Start with `ashfox 1` and a `sprite` block. Set `profile` to `item`, `icon`, `tile`, `ui_9slice`, `crosshair`, `hud_bar` or `decal`. The two `canvas` dimensions independently accept 1–256 whole pixels. Omitting the canvas selects 128×128. The origin is at the top left. X increases rightward and Y downward.

Only `ui_9slice` takes `slice`, and it requires four margins in left, right, top, bottom order. Leave at least one central row and column. PNG delivery includes a `<target>.sprite.json` sidecar with the `nineSlice` margins.

```ashfox
ashfox 1
sprite plaque {
  import "std/sprite/finish" as rim;
  profile = ui_9slice;
  canvas = (48px, 24px);
  slice = (5px, 5px, 5px, 5px);
  export resource brass : material { ramp = [#22172b, #804637, #d28c43, #ffe69e]; }
  rect frame { at = (1px, 1px); size = (46px, 22px); material = brass; tone = 2; finish = rim.cloth; }
  fill face { material = brass; tone = 1; clip_to = frame; inset = 3px; outline = off; }
}
```
## Geometry

Give each plane a unique name, a `material` reference and a zero-based `tone`. Use whole pixels for geometry. A sprite can have up to 96 planes.

| Plane | Coverage |
| --- | --- |
| `fill` | Entire canvas before clipping |
| `rect` | `at` and positive `size`, including top and left edges, excluding bottom and right |
| `disc` | Cells whose centers lie on or inside the ellipse bounded by `at` (top left) and `size`. Equal axes give a circle. Subtract a smaller disc in the same mask for a ring. |
| `dot` | One cell at `at` |
| `line` | Both `from` and `to` endpoints, with `thickness = 1px;` |
| `polygon` | 3–32 `points`, even-odd fill at cell centers, top and left included on ties |
| `patch` | `at` and equal-width `rows` of digits and dots, up to 256×256. Dots are empty. Optional `index` selects one digit. |
| `part` | A reusable `mask` placed at `at` |

A mask declares its local `size` and up to 32 named shapes. Additive shapes inherit the plane tone or set a local `tone` for a facet. Use `mode = subtract;` for a cutout. Later additions can fill a cutout. The outline surrounds the combined mask.

```ashfox
ashfox 1
sprite pennant {
  profile = icon;
  canvas = (24px, 24px);
  export resource silk : material { ramp = [#271737, #71294d, #bc3951, #ff9367]; }
  export resource cloth : mask {
    size = (16px, 12px);
    rect field { at = (0px, 0px); size = (16px, 12px); }
    polygon fold { points = [(0px, 0px), (7px, 0px), (3px, 12px), (0px, 12px)]; tone = 3; }
    rect notch { at = (14px, 5px); size = (2px, 2px); mode = subtract; }
  }
  part banner { mask = cloth; at = (4px, 6px); material = silk; tone = 2; }
}
```

## Color and clipping

- A material accepts `opacity` from 0.25 to 1, defaulting to 1. For example, `opacity = 0.82;` keeps the exact ramp RGB and sets alpha to 209. The compiler rounds 255 times the opacity to the nearest byte. Each plane replaces the full RGBA value beneath it without blending. Empty cells have alpha zero.
- Declare 4–8 exact `#RRGGBB` stops, dark to light. Adjacent weighted sRGB values must rise by at least 8/255. Shift hue in the ramp itself. The default one-cell outline uses stop zero. Set `outline = off;`, a fixed stop such as `outline = 1;`, or `outline = sel_out;` to use one stop below the darkest adjacent tone, clamped to zero.
- Set `top` for the upper and left edges and `shadow` for the lower and right edges. Light wins ties. A `finish` supplies both stops. Direct settings override them. The `std/sprite/finish` module exports `metal`, `cloth` and `panel`.
- Set `clip_to` to an earlier plane. The clip uses occupied cells after digit selection, ordered cutouts and clipping. It excludes the outline. Each pixel of `inset` removes a ring along the outer boundary and holes. Insets and outlines use four neighbors. The outline obeys the clip and paints at its plane's depth.
- A non-tile plane must intersect the canvas. Tiles wrap both axes. For physical block faces, bind a `surface_texture` recipe to a `surface` in your pack.
- Optional `dither = 1;` through `15` chooses the next brighter stop at that many positions of a 4×4 Bayer pattern. Use `intent = glyph;` or `intent = highlight;` for intentionally narrow or isolated marks.

## Imports

Import both the shape module and the ramp module directly in the consuming sprite. Imports are local to their module. Only selected resources count toward the 64-per-kind limit. The standard font provides masks and pixel metrics `font.metrics.baseline` and `font.metrics.advance`.

```ashfox
ashfox 1
sprite number {
  import "std/sprite/ui/damage_font" as font;
  profile = icon;
  canvas = (32px, 40px);
  part numeral { mask = font.digit_8; at = (0px, 0px); material = font.digit_normal; tone = 4; intent = glyph; }
}
```
