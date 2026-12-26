# Dimensions and pixel detail

Use shared dimensions to resize a model without losing its proportions.
Anchor small texture marks, such as eyes, so they keep their pixel size while
the surrounding shape changes. This guide includes a complete head study you
can ask your agent to build and modify.

## Share dimensions

Declare `design` inside a module or asset source unit. Fields have explicit
types and one expression each. Use `Design.field` locally or
`alias.Design.field` for an exported design in an explicitly imported module.
Vector fields also support `.x`, `.y`, and `.z` where that axis exists.

Forward references are allowed. Cycles, duplicate names, namespace shadowing,
missing fields, private imports, and unit mismatches are rejected. A named
`check` requires a boolean expression and rejects the candidate when false.
Checks describe authored relationships; they do not measure the rendered model
or move geometry to make a condition true.

Name frequently used positions with `vec3<unit>` fields. These values help place
parts consistently; they do not create joints or attach parts by themselves.

| Expression | What it does |
| --- | --- |
| `texels(length, density)` | Nonnegative `unit` length, positive `integer` pixels per unit; the result must be an integral `texel` value. No rounding. |
| `mirror_x(point, plane)` | Reflect a `vec3<unit>` point about an explicit X plane coordinate in `unit`. Y and Z variants are also available. This does not mirror geometry, frames, or UVs. |
| `box_origin(anchor, size, alignment)` | Return `anchor - size * alignment` componentwise. Size is positive `vec3<unit>`; alignment is `vec3<ratio>` with each component in `[0,1]`. |

Keep arithmetic exact. A half-unit origin can be valid while a fractional
chart dimension is not. Geometry, skeleton origins, chart dimensions, and
surface recipe values can consume the same design. The resulting surface
must still match the chart declared by its surface contract. Atlas placement is explicit: declare complete
`vec2<texel>` design fields for calculated chart origins.

## Resize a head without enlarging its eyes

Save this complete source as `study.ashfox` and run `ashfox build study.ashfox`. Change `width` from `4u` to
`6u`: the box and chart dimensions follow together, while both eye stamps stay
exactly one pixel wide. The atlas stays explicit and bounded.

```text
ashfox 1
model study {
  import "std/model/grain" as grains;
  export design Dimensions {
    width: unit = 4u;
    height: unit = 4u;
    depth: unit = 4u;
    size: vec3<unit> = (Dimensions.width, Dimensions.height, Dimensions.depth);
    ground: vec3<unit> = (0u, 0u, 0u);
    origin: vec3<unit> = box_origin(Dimensions.ground, Dimensions.size, (0.5, 0, 0.5));
    chart_width: texel = texels(Dimensions.width * 2 + Dimensions.depth * 2, 1);
    chart_height: texel = texels(Dimensions.height + Dimensions.depth, 1);
    atlas_width: texel = 64px;
    atlas_height: texel = 32px;
    chart_origin: vec2<texel> = (0px, 0px);
    check eye_space = Dimensions.width >= 4u;
    check fits_atlas_width = Dimensions.chart_width <= Dimensions.atlas_width;
    check fits_atlas_height = Dimensions.chart_height <= Dimensions.atlas_height;
  }
  export resource HeadRig : rig_contract {
    joint root {
      parent = none; role = root;
      channels = (rotation, scale);
    }
  }
  export skeleton HeadSkeleton : HeadRig {
    bind root {
      parent_origin = Dimensions.ground;
    }
  }
  export resource Fur : surface_contract {
    chart snout { layout = box; size = (8px, 4px); coverage = opaque; }
    chart head { layout = box; size = (Dimensions.chart_width, Dimensions.chart_height); coverage = opaque; }
    chart plume { layout = box; size = (8px, 3px); coverage = opaque; }
    material = opaque;
  }
  export surface red_fur: Fur {
    material = opaque;
    texture atlas {
      atlas = (Dimensions.atlas_width, Dimensions.atlas_height);
      background = bg; background_alpha = 255;
      palette {
        bg = #2c201d;
        dark = (#2e1e1a, #4a3028, #6b463b);
        muzzle = (#784628, #b57b50, #f0c28e);
        coat = (#5a1c10, #b94722, #ef8040);
        cream = (#7d4b28, #d29a62, #ffe1a8);
        eye = #090707;
      }
      stamp eye { size = (1px, 2px); dot iris { at = (0px, 1px); fill = eye; } dot glint { at = (0px, 0px); fill = cream; } }
      chart snout { layout = box;
        at = (0px, 16px); fill = muzzle; grain = grains.clustered;
        pattern border { paint = cream; width = 1px; edges = bottom; }
        face north { fill = dark; }
      }
      chart head { layout = box;
        at = Dimensions.chart_origin; fill = coat; grain = grains.clustered;
        pattern border { paint = cream; width = 1px; edges = bottom; }
        face up { fill = dark; }
        face north {
          stamp eye { anchor = top_left; offset = (0px, 1px); protect = true; }
          stamp eye { anchor = top_right; offset = (0px, 1px); protect = true; }
        }
      }
      chart plume { layout = box;
        at = (24px, 16px); fill = cream; grain = none;
        pattern border { paint = dark; width = 1px; edges = bottom; }
      }
      grain grains.clustered { seed = 8923; }
    }
  }
  export component Head {
    requires rig skeleton: HeadRig;
    requires surface skin: Fur;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube head {
          at = Dimensions.origin;
          size = Dimensions.size;
          surface = skin.head;
        }
        cube plume {
          at = (-1u, 4u, -1u);
          size = (2u, 1u, 2u);
          pivot = (0u, 4u, 0u);
          rotate = (0deg, 22.5deg, 0deg);
          surface = skin.plume;
        }
        cube snout { at = (-1u, 0u, -4u); size = (2u, 2u, 2u); surface = skin.snout; }
      }
    }
  }
  export motion idle : HeadRig {
    purpose = rest;
    duration = 2s; fps = 20; loop = loop;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 1s = (0deg, 3deg, 0deg) linear;
      key 2s = (0deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = HeadSkeleton;
  motions = [idle = idle];
  use head : Head { skeleton = HeadRig; skin = red_fur; }
}
```

## Fixed-size marks and protected detail

A stamp uses either `at = (xpx, ypx)` or an `anchor` and explicit signed
`offset`. Anchors are `top_left`, `top`, `top_right`, `left`, `center`, `right`,
`bottom_left`, `bottom`, and `bottom_right`. They align the complete stamp
rectangle within the face. Positive offset moves right/down in that face's
pixel coordinates; negative offset moves left/up. The engine never scales a
stamp. A centered stamp with an odd remaining pixel count fails off-grid,
rather than picking a rounding direction. Pick a corner anchor or change the
authored dimensions to resolve it.

`anchor` only positions the stamp rectangle. `flip = x` reflects its pixel
contents horizontally inside that rectangle; `y` reflects vertically, `xy`
reflects both, and omitted or `none` keeps the original. Placement, dimensions,
transparent cells, and the protection rectangle keep their original bounds.

For example, an 8-pixel-deep head with an asymmetric 3×3 eye can use:

```text
stamp eye { size = (3px, 3px); rect outline { at = (0px, 0px); size = (3px, 1px); mirror = y; fill = outline; } dot outline_2 { at = (0px, 1px); fill = outline; } rect iris { at = (1px, 1px); size = (2px, 1px); fill = iris; } }
chart head { layout = box;
  at = (0px, 0px); fill = coat;
  face west { stamp eye { anchor = top_left; offset = (1px, 2px); } }
  face east { stamp eye { anchor = top_right; offset = (-1px, 2px); flip = x; } }
}
```

This is a placement fragment: declare its palette and matching chart as in the
complete example above. Opposite faces have opposite local horizontal
orientation. Mirrored anchors align the rectangles; reflecting the asymmetric
contents aligns the iris. Check both rendered sides. Do not impose reflection
on deliberately different marks such as scars or a wink.

Optional `protect = 1px` freezes the stamp rectangle (including transparent
dot cells) and its surrounding margin against later voxel tone and grain.
The complete protected rectangle must fit the face. Protection does not paint
alpha, override chart coverage, reserve exclusive space, or stop a later
explicit stamp from painting over it. Without `protect`, existing stamp pixel
protection and raster behavior remain unchanged.

Large color regions belong to surfaces; eyes and crests belong to deliberate
stamps; grain supplies bounded within-ramp variation. Keep silhouette, actual
depth, and attachments in geometry. Do not add coplanar geometry for paint
marks or build staircase approximations of smooth curves.

Atlas translation must preserve each face's local pixel result. Resizing a
chart may change procedural grain near boundaries; identical seeds alone do
not guarantee every previous pixel survives a size change. Review resized
faces at nearest-neighbor detail and native gameplay scale.

## Check a resized model

Compare the original and resized model from the front and both sides. Look at
it at gameplay size, then inspect the eye marks closely. Confirm that the eyes
keep their intended pixel size, the spacing follows the wider head, and no
texture stretches or unexpected gaps appear.

A useful refinement request is: “Make the head wider, keep both eyes the same
pixel size, and preserve the expression.” Review motion again after changing
parts near a joint.

Use `check study.ashfox` to inspect node IDs, measurements, surface details,
and declared `outputs`/`previews`. See the [CLI observation guide](observe.md)
to declare preview views. Measurements describe
the resting geometry; watching the rendered model is still necessary to judge
its appearance and moving attachments.
