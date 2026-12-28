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

## Stretch a panel

Set the guides in the original canvas, including transparent pixels. This
asymmetric plate leaves a wider strip at the right for its badge.

```ashfox
ashfox 1 sprite plate {
  profile = ui_9slice;
  canvas = (56px,52px);
  slice = (8px,10px,6px,8px);
  layout {
    minimum = (24px,20px);
    content = (9px,7px,36px,36px);
    horizontal = repeat;
  }
  hit = (1px,1px,54px,50px);
  export resource ink : material { ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }
  part surface {
    anchor badge { at = (52px,3px); }
    rect face { at = (1px,1px); size = (54px,50px); material = ink; tone = 1; }
  }
}
```

- The optional `layout` block requires a minimum destination size and a
  content rectangle in (x, y, width, height) order. Keep a positive middle
  span, content area and hit area at minimum size. Each rectangle retains
  its four edge insets. Without `layout`, the middle patch is the content.
- Each of `horizontal` and `vertical` defaults to `stretch`. Use `repeat` for a
  tileable strip. It repeats from the near side and clips the last copy.
  Corners stay fixed. Edge strips change along one axis and the center
  follows both settings. Sample each patch with nearest filtering.
- `resolveSpriteLayout(frame, width, height, scale)` takes whole logical
  pixels and a positive integer display scale. Each patch has a full-canvas
  source, a scaled target rectangle and a scaled tile size. Add the packed
  origin only when looking up texels. The result also gives content, pivot,
  sockets and hitboxes. Anchors in the fixed strips follow their edge or
  corner. Middle anchors follow the proportional cell even on repeated art.
  At 73×35 and scale 1, `surface:badge` lands at (69.5, 3.5).
- On any sprite, `hit` defines one fixed input rectangle across all poses.
  Without it use the whole canvas. Test the near edges inclusively and the
  far edges exclusively. A moving knob or pressed label cannot move this area.

## Bind a control

This smaller plate binds its poses to input. A one-frame clip can hold any part
override. Reserve separate transparent poses for independent overlays.

```ashfox
ashfox 1
sprite button {
  profile = icon;
  canvas = (24px, 16px);
  export resource ink : material { ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }
  part surface {
    rect face { at = (1px,1px); size = (22px,13px); material = ink; tone = 1; }
  }
  frame rest {}
  frame down { override { target = surface; move = (0px,1px); } }
  clip normal { ticks_per_second = 8; loop = once; steps = [(rest,1)]; bind { state = idle; } }
  clip light {
    ticks_per_second = 8; loop = once; steps = [(down,1)];
    events = [(0,shine)];
  }
  clip over {
    ticks_per_second = 8; loop = loop; steps = [(rest,3),(down,1)];
    bind { state = hover; enter = light; }
  }
  clip push { ticks_per_second = 8; loop = once; steps = [(down,1)]; bind { state = pressed; } }
}
```

Give each state at most one binding per sprite. An optional `enter` names an
unbound `once` clip on the same sprite. The game pack remaps both references.
Use atlas delivery for controls and layout guides.

1. Pass host flags, previous capture and an optional input edge to
   `resolveSpriteInput`. A press inside captures. Release inside activates
   once. Release outside, lost capture (`cancel`) or disabling cancels.
   Supply `inside` independently of hover for touch. Use `activate` for a
   keyboard or controller edge. Only the returned action can trigger gameplay.
2. Create `spriteBindings(atlas, sprite)` once per control and pass each
   resolved input to it. Draw the base, value, selected, checked and focused
   poses in that order where bound. Disabled takes priority over pressed,
   hover and idle. Missing base bindings use idle if present. Disabling drops
   focus and transient effects while keeping selection, check and value.
3. Keep one player per active state. On the first host snapshot, skip
   `enter` and sample the bound clip silently at its last pose for `once`
   or first pose for `loop`. Only a state change plays an entry. Carry any
   remaining time into the bound clip at its own tick rate. Repeated input
   and resizing keep the current player. Drop departed states immediately.
   Cancel to rest settles silently. Re-enabling skips entry effects, but a
   directly bound idle clip can play when changing from disabled to idle.
   Visual action cues run once and stop on a new action, disable or disposal.
4. For `bind { state = value; }`, use a `once` clip. Seek silently to the
   returned tick, the finite input in [0, 1] times clip duration. Zero
   shows the first pose and one holds the last. For a slider, move the
   handle and fill together in each frame. For a gauge, hide the fill and
   highlight at zero and move both under a track mask at other values.
   For a cooldown, reverse the authored order. Value and action clips take
   no entry clip.

### Reduced motion and window content

Set `reducedMotion` in the control input snapshot (Three.js
`control.input({ hover: true, reducedMotion: true })`, Bevy
`SpriteInput { hover: true, reduced_motion: true, ..Default::default() }`).
The shared input name is `reducedMotion`. It defaults to false. You can
change it during playback. The same update finishes one-shots, removes
transient cues and holds loops on their first frame. Values and gameplay
actions still follow input. Skipped ticks emit no markers. Clearing the
flag resumes loops from zero without replaying completed effects.

A window with `idle` bound to open and `disabled` bound to close mounts
fully open by default. To animate opening, mount it with `enabled` false,
then set `enabled` true. Read the idle frame after each update with
`control.frame('idle')` or Bevy's `control.layers()`. Reveal content once
when that frame first reaches the open clip's final pose, such as
`panel_base#ready`. This also works when the `content` marker is skipped.
Use this single readiness check for both modes and clear it on close.

### Horizontal gauges

Create a gauge once at its native canvas size. The game owns the value,
positive maximum and warning condition. In Three.js use
`const hp = screen.gauge(0, 'health', { x: 36, y: 16, w: 128, h: 12 })`.
Call `hp.update(value, maximum, warning, reducedMotion)` before the usual
`screen.advance(seconds)`. Use `hp.place(box)` to move it and
`screen.remove(0)` to retire it. In Bevy use
`let mut hp = atlas.gauge("health")?;`, then
`hp.update(&atlas, value, maximum, warning, reduced_motion, seconds)?;`.
Draw each result of `view.draw_gauge(&atlas, &hp)?` like a normal
`SpriteDraw`. Reserve five successive layers. Both players use the host clock.

The first reading settles immediately. The player clamps the fraction to
[0, 1] and rounds to whole columns, including when the maximum changes.
A hit starts the trail at its current displayed position, preserving
subpixel progress until drawing. Healing clears the trail and lights the
leading edge. Reduced motion clears both effects and freezes the warning
on its first pose. Read the live and trailing column counts from
`hp.live` and `hp.trail` (methods in Bevy).

- Bind the gauge's `value` clip with the empty frame first. Each pose must
  cover its interval. Bind a single trail pose with `bind { state = trail; }`.
  Place `start` and `end` anchors at the first and last pixels of the top
  rail row, with equal top and bottom margins. The part path is arbitrary.
- Bind `loss` and `gain` to one-shots and `warning` to a loop without entry
  clips. Each role uses the owner's binding or a single shared binding in
  the atlas. Only gauges using a warning need that role. The loss clip's
  `edge` anchor gives the remaining distance in whole columns relative to
  its initial positive X. Hide it at zero. Gain starts just beyond the live
  columns and clips to the rail. The warning overlays the gauge at its origin.

### HUD color

For Bevy, draw the HUD in a separate non-HDR `Camera2d` pass with
`Tonemapping::None` over the tone-mapped scene. A shared HDR pass applies
the scene's tone curve to text and panels too. The atlas loader preserves
RGB and converts partial coverage once using `1 - sRGB_to_linear(1 - alpha)`
to approximate the density of dark panels on the browser canvas. Alpha
209 becomes 248. Transparent and opaque pixels stay unchanged. Colored
translucent art and very dark backgrounds can still differ between engines.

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

Import a profile with `import "std/core/palette/ramps" as ramps;` and write `profile = ramps.cool; ramp = [#88aabb];` in a material to generate five stops centred on the base colour. Use the unqualified name for a local `ramp_profile`.

- A material accepts `opacity` from 0.25 to 1, defaulting to 1. For example, `opacity = 0.82;` keeps the exact ramp RGB and sets alpha to 209. The compiler rounds 255 times the opacity to the nearest byte. Each plane replaces the full RGBA value beneath it without blending. Empty cells have alpha zero.
- Declare 4–8 exact `#RRGGBB` stops, dark to light. Adjacent weighted sRGB values must rise by at least 8/255. Shift hue in the ramp itself. The default one-cell outline uses stop zero. Set `outline = off;`, a fixed stop such as `outline = 1;`, or `outline = sel_out;` to use one stop below the darkest adjacent tone, clamped to zero.
- Set `top` for the upper and left edges and `shadow` for the lower and right edges. Light wins ties. A `finish` supplies both stops. Direct settings override them. The `std/sprite/finish` module exports `metal`, `cloth` and `panel`.
- Set `clip_to` to an earlier plane. The clip uses occupied cells after digit selection, ordered cutouts and clipping. It excludes the outline. Each pixel of `inset` removes a ring along the outer boundary and holes. Insets and outlines use four neighbors. The outline obeys the clip and paints at its plane's depth.
- A non-tile plane must intersect the canvas. Tiles wrap both axes. For physical block faces, bind a `surface_texture` recipe to a `surface` in your pack.
- Optional `dither = 1;` through `15` chooses the next brighter stop at that many positions of a 4×4 Bayer pattern. Use `intent = glyph;` or `intent = highlight;` for intentionally narrow or isolated marks.

## Imports

Import both the shape module and the ramp module directly in the consuming sprite. Imports are local to their module. Only selected resources count toward the 64-per-kind limit. The keycap ships its size and artwork together. Declare fonts in the [UI pack](../guides/ui-skins.md).

```ashfox
ashfox 1
sprite key {
  import "std/sprite/ui/keycap" as cap;
  profile = icon;
  canvas = cap.key.canvas;
  part key { use = cap.keycap; }
}
```
