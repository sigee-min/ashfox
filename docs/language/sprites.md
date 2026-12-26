# Sprite syntax reference

A sprite produces a PNG from named planes drawn in declaration order. Every occupied cell takes one exact color from an authored ramp. Transparency has its own index, so black ink stays opaque. See [Create item sprites and tiles](../guides/sprites.md) for review and delivery.

## Canvas and profile

Start with `ashfox 1` and a `sprite` block. Set `profile` to `item`, `icon`, `tile`, `ui_9slice`, `crosshair`, `hud_bar` or `decal`. The two `canvas` dimensions independently accept 1–256 whole pixels. Omitting the canvas selects 128×128. The origin is at the top left. X increases rightward and Y downward.

Only `ui_9slice` takes `slice`, and it requires four margins in left, right, top, bottom order. Leave at least one central row and column. PNG delivery includes a `<target>.sprite.json` sidecar with a `frames` list and a `clips` table. Each sliced frame carries its `nineSlice` margins.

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
## Painted parts

A part groups named planes in draw order. Give it children directly, or place a
painted resource with `use`. A resource keeps the materials, masks and finishes
from its defining module. The consumer imports only the module it places.
Use `mask` with `material` and `tone` when you want to paint a single mask yourself.

Place the standard 32×32 sword with a single import. For a 24×24 canvas, use `gear.sword_24`. The `std/sprite/item/potion` and `std/sprite/item/equipment` modules provide `potion` and `shield` in the same sizes.

```ashfox
ashfox 1 sprite inventory_slot {
  import "std/sprite/item/weapon" as gear;
  profile = item;
  canvas = (32px, 32px);
  part blade { use = gear.sword; }
}
```

Define a stud locally, place two copies and attach a third to the second stud's tip. To share the stud, move both the metal and stud declarations into a module and qualify the stud name with the import alias.

```ashfox
ashfox 1 sprite clasp {
  export resource metal : material { opacity = 0.82; ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }
  export resource stud : part {
    origin = (1px,1px);
    anchor tip { at = (2px,1px); }
    patch face {
      at = (0px,0px); rows = [".0.","000",".0."];
      material = metal; tone = 2;
    }
    dot glint { at = (1px,0px); material = metal; tone = 3; outline = off; }
  }
  export resource brass : material { ramp = [#22142a,#804637,#d28c43,#ffe69e]; }
  profile = icon; canvas = (24px,16px);
  part row {
    at = (5px,8px);
    part rivet { use = stud; repeat { count = 2; step = (6px,0px); } }
    part end { use = stud; relative = "rivet[1].tip"; at = (5px,0px); turn = 1; }
    override { target = "rivet[1].glint"; hide = true; }
    override { target = "end.face"; material = brass; move = (0px,1px); }
  }
}
```

### Placement and names

- Coordinates name integer cell centers. Subtract `origin`, reflect the x coordinate
  with `mirror = x`, rotate clockwise by `turn` quarter turns (0–3), then add `at`
  and the repeat displacement. Apply the parent transform last. An instance can
  replace its exported origin. Omitted coordinates default to zero. Edge light
  stays at the upper left and dithering stays on the canvas grid.
- Put `anchor name { at = (x,y); }` inside a part. A sibling can use
  `relative = sibling.name;` even before that sibling is drawn. Quote paths
  containing brackets. Each sibling name and each local anchor name must be
  unique. References must resolve without cycles.
- Each repeat draws the whole subtree in ascending index order, starting at zero.
  Give a positive `count` and either `step` or `radius`. For example,
  `repeat { count = 8; radius = 12px; }` places eight copies clockwise from
  the right without rotating them. Round each offset component to the nearest
  cell, with ties within 0.000000001 pixels rounded away from zero.
- Addresses follow names, so inserting a sibling leaves `row.rivet[1].face`
  and `row.rivet[1]:tip` unchanged. Each `override` targets one descendant
  relative to its containing part. Combine `hide`, `turn`, `mirror`, `mask`, `move`
  (an offset in the target's parent coordinates) and `material` (a replacement ramp)
  in one block per target. The outer caller wins for each supplied field.
  Keep all referenced stops available on the new ramp.
- A plane can `clip_to` an earlier, unrepeated plane in its own group. Repeat
  the group to repeat the clip. Hiding a clip source hides its dependent paint.
  A clipped fill covers the transformed mask, including across the local origin.

The compiler checks up to 32 levels, 96 expanded planes, 16,384 instances,
524,288 combined patch cells, other mask operations, anchors and overrides,
and 1,048,576 UTF-16 units for qualified paths. Local offsets are within
±256 pixels and transformed coordinates within ±8,192. Hidden parts count
toward the limits. The compiler checks each plane before emitting it.

## Frames and clips

Name a pose with `frame`. Leave the block empty to show the base drawing.
Use `from` to inherit the edits of one earlier frame. Only fields you supply
change, so the second bead below stays raised when it lights up.

```ashfox
ashfox 1 sprite beads {
  export resource lake : material { ramp = [#11152c,#235172,#24b4be,#abffee]; }
  export resource sun : material { ramp = [#21152b,#a04926,#f3a735,#fff2a0]; }
  profile = icon;
  canvas = (16px,10px);
  part bead {
    at = (3px,4px);
    repeat { count = 2; step = (7px,0px); }
    rect face { at = (0px,0px); size = (3px,3px); material = lake; tone = 2; top = 3; }
  }
  frame rest {}
  frame up { override { target = "bead[1]"; move = (0px,-1px); } }
  frame lit {
    from = up;
    override { target = "bead[1].face"; material = sun; }
  }
  clip pulse {
    ticks_per_second = 10;
    loop = loop;
    steps = [(rest,3), (up,1), (lit,3), (up,1)];
    events = [(0,start), (4,flash)];
  }
}
```

- Write one `override` per target in a frame, starting the path at the sprite
  root. Use `move` for the offset from the original placement. Replacing an
  inherited offset does not add to it. Set `turn` to 0–3 clockwise quarter
  turns and `mirror` to `x` or `off`. Use `hide = true;` to hide a subtree
  and `hide = false;` to show it again. A hidden parent hides its children.
- On a painted plane, `mask = art.edge;` exchanges the silhouette and
  `material = sun;` exchanges the ramp. Each referenced tone must exist.
  Anchors follow the pose. Visible anchors become sockets at cell centers
  measured from the top left canvas edge, so cell (0,0) gives (0.5,0.5).
- A clip lists one or more (frame, duration) pairs. The rate and durations
  are positive whole numbers. Use `loop = once;` to hold the last pose.
  Optional events are (tick, name) pairs in time order. Ticks start at zero
  and must be less than the total duration. Ties retain source order.
- Declare up to 64 frames and 64 clips. Use every frame in at least one clip.
  Each clip can contain up to 16,384 steps and 16,384 events. The layout
  limits above apply across the base and poses, with 96 planes per pose.
  The preview uses the first declared pose. Clips can share a pose when
  its pixels and geometry match. The PNG stacks the distinct canvases vertically in `frames` order.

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
| `part` | A placed `mask`, a painted resource referenced by `use`, or a group of planes |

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
