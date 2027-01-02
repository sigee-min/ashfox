# Model syntax reference

Ashfox source describes an asset's geometry, surfaces, rig, and motions. A
model source compiles directly through the [CLI](../guides/cli.md). Start every source
file with the exact header `ashfox 1`, then write one source unit.

The examples in this page are deliberately labeled. A **snippet** is a
fragment to place in a larger source file. A **complete source** includes its
header, unit, declarations, and assembly and can be used as one small asset
source file.

For the full specification, see [values and expressions](values.md),
[components and sockets](components.md), and [model textures](textures.md).
Other asset kinds share `ashfox 1` with [sprite](sprites.md), [sound](sounds.md), and [structure](structures.md) declarations.

## Placement traits

A model or structure can declare one unnamed `traits` block inside its entry.

```text
traits {
  tags = [seat, wood, style.rustic];
  mount = ground;
  collision = solid;
  access = [north];
  clearance = 0.5m;
  join = none;
  activities = [rest];
}
```

Omitting the block or a field uses the same defaults. Mount defaults to `ground`
and also accepts `wall`, `ceiling`, `surface` and `span`. Collision defaults to
`solid` and also accepts `walkable`, `flat`, `overhang` and `none`. Join defaults
to `none` and also accepts `run` and `corner`. Clearance defaults to zero metres
and must be nonnegative. All three lists default to empty. Access lists the
north, south, east or west sides that must stay reachable. Tags and activities
accept lowercase tags with optional dotted segments. The compiler sorts and
deduplicates the lists.

The directory compiler exposes these facts on `assetProfile`. It measures bounds,
occupied metre cells and flat supports at least 0.2 m wide along both axes.
The footprint is the union of half-open XZ cell ranges. Sockets come from
[hook anchors](hooks.md). These measurements cannot be assigned in source.

When selecting a profile, `pickAsset(query, pool, seed, siteId)` requires every
tag in `all`, at least one in a nonempty `any`, and no tag in `none`. Each pool
entry pairs a profile with a positive finite weight. Profile IDs must be unique
across the pool. A duplicate ID raises a `RangeError` even if a profile does
not match the query. With a fixed seed and site,
adding a candidate changes the selection only if that candidate wins. An empty
match returns a warning with the nearest tags. Pass `true` as the fifth argument
for a required slot to receive an error instead.

## 1. Source units

This page covers model units: reusable `module` and entry-oriented `model`.
For other asset kinds, see [sprites](../guides/sprites.md) and [sounds](../guides/sounds.md).
Declarations inside a unit can be exported so another unit can refer to them.

**Snippet — two source unit shapes:**

```text
ashfox 1
module creatures {
  // reusable declarations go here
}
```

```text
ashfox 1
model fox {
  // declarations and the exported model assembly go here
}
```

Use braces for blocks and end property assignments with `;`. A component
`use` also ends with `;` after its closing brace. Keep one
unit per source file. Start every file with `ashfox 1`.

### Imports and names

Imports use a quoted relative path (`"./animation.ashfox"`) or built-in standard-library
path ("std/model/rig/biped"). Use an alias and qualify declarations as `alias.name`,
or import selected names directly with `import "std/core/material/metal" { worn_steel, brass };`.

**Snippet — importing a reusable animation module:**

```text
import "./animation.ashfox" as animation;

skeleton = animation.GriffinSkeleton;
motions = [idle = animation.idle];
```

The path, alias, declaration name, and every required binding are explicit.
Ashfox does not choose a rig, surface, chart, or joint from a similar name.
Use `export` on a declaration that another source unit or the entry assembly
must use.

## 2. Values and declarations

Assignments use `name = expression;`. Common literal units are:

| Literal          | Meaning                             |
| ---------------- | ----------------------------------- |
| `4u`             | model units for positions and sizes |
| `0.5m`           | placement clearance in metres       |
| `16px` or `16tx` | texture pixels                      |
| `12deg`          | rotation degrees                    |
| `1.5s`           | motion time in seconds              |
| `0.5` or `50%`   | scale or strength ratio             |
| `16`             | an integer, such as density or fps  |
| `true`, `false`  | a boolean                           |
| `#d16b3a`        | a color                             |

Vectors use parentheses, for example `(0u, 4u, 0u)`,
`(0deg, 10deg, 0deg)`, or `(1, 1, 1)`. Expressions can use
named values, arithmetic, comparisons, and vector members such as `.x`, `.y`,
and `.z`. Keep the unit that the surrounding declaration expects; `4u` and
`4px` are different values.

The supported declaration families are:

- `design` for exact shared dimensions and named checks. See [Precision
  modeling](../guides/precision-modeling.md) for the complete tested pattern.
- `resource Name : rig_contract` and `skeleton` for motion joints and their concrete rest
  frames.
- `resource Name : surface_contract` and `surface` for chart layouts, materials, and pixels.
- `component` for reusable geometry with typed ports.
- `motion` for named rig-joint tracks.
- `settings`, `skeleton`, `motions`, `use`, and `connect` statements directly inside `model` for the selected skeleton, motions, component instances, and optional socket connections.

Declare motion purpose with `purpose = collapse;` for held falls that require ground contact. Use `stride` or `symmetric_stride` for gait checks, `aim` or `aim_rest` for grip alignment, and `rest` or `action` for other clips. Renaming a motion does not select its purpose.

Set `role = seat;` on a rig anchor to request a cabin clearance check. A `SeatMount` socket declares its own clearance target.

A model can document a gate exception with `waive ground_contact = "Suspended display";` in the model body. Use a known model gate once and give a nonempty reason. The audit retains the measured result and reason. Only the named gate stops blocking delivery. The score and required threshold still apply.

## 3. Geometry and surfaces

### Components and geometry

A component owns a reusable geometry tree. A usual model component requires
a rig contract and a shared or inferred surface contract, binds its geometry bones to rig
joints, and assigns a chart to every cube or plane.

**Snippet — a rig-bound component:**

```text
export component CreatureBody {
  requires rig skeleton: CreatureRig;
  requires surface skin: Fur;
  bind bone root to skeleton.root;
  geometry {
    bone root {
      cube torso {
        at = (-2u, 0u, -2u);
        size = (4u, 4u, 4u);
        surface = skin.body;
      }
    }
  }
}
```

Geometry nodes may be nested as follows:

| Node                 | Required properties                                 | Useful optional properties                                                                                                                              |
| -------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bone`               | none                                                | `at`, `rotate`, `pivot`, `visible`                                                                                                                      |
| `cube`               | `at`, `size`, one surface chart                     | `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror`, `mirror_x`                                                                                 |
| `plane`              | `at`, `size`, `u_axis`, `v_axis`, one surface chart | `rotate`, `pivot`, `visible`, `mirror_x`                                                                                                                |
| `taper`              | `at`, `size`, `top_scale`, one surface chart        | `axis` (`x\|y\|z`, default `y`), `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror`, `mirror_x`                                                |
| `wedge`              | `at`, `size`, one surface chart                     | `slope` (`north\|south\|east\|west`, default `north`), `offset`, `rotate`, `pivot`, `visible`, `inflate`, `mirror`, `mirror_x`                          |
| `cylinder`           | `at`, `radius`, `height`, one surface chart         | `sides` (`6\|8\|12`, default `8`), `axis` (`x\|y\|z`, default `y`), `radius_top` (default `radius`), `offset`, `rotate`, `pivot`, `visible`, `mirror_x` |
| `locator`            | none                                                | `at`, `rotate`, `visible`                                                                                                                               |
| `face` inside a cube | none                                                | `enabled`, `rotate`                                                                                                                                     |

`inflate` moves both faces of an axis outward, or inward when negative. One number applies to all
three axes; `(x, y, z)` sets each. Size, UVs and chart stay whole units, so
`size = (1u, 9u, 1u); inflate = (-0.25u, 0u, -0.25u);` draws a half-unit thick rod. No axis may
turn inside out, and at most one may become flat.

Bones can contain bones, cubes, planes, tapers, wedges, cylinders, and locators. Cubes can contain face
blocks named `north`, `south`, `east`, `west`, `up`, or `down`. A face rotation
is one of `0`, `90`, `180`, or `270`. Giving a `cube`, `plane`, `taper`, `wedge`, or `cylinder` `mirror_x = <id>;`
synthesizes a sibling mirrored across `x = 0` with flipped `rotate.y`/`rotate.z`,
mirrored UV orientation, and swapped `east`/`west` face overrides. The copy is a true
mirror: an `axis = x` taper narrows toward the reflected end, a wedge's `east`/`west`
slope swaps, and a plane keeps its front face on the reflected side. A cylinder copy
mirrors its geometry and reuses its chart unmirrored. `mirror = true` on a cube, taper,
or wedge mirrors that node's face UVs in place.
`taper`, `wedge`, and `cylinder` export cleanly to glTF/GLB (`LOD0`/`LOD1`/`LOD2`) and fail closed on Minecraft block/actor targets (`java_block`/`bedrock`/`geckolib5`).

The compiler and model audit reject outward cube faces sharing any coplanar area, even across joints or rotations. Trim the intersection or split the pieces at the seam. Opposite internal faces and edge contacts are valid.

### Collision on a part

Omit `collision` for automatic fitting. A cube, plane, taper, wedge or cylinder
can have one unnamed `collision` block. Use `exclude` without boxes for visible
decoration. Use `proxy` with one or more boxes to replace only that part's solids.

```text
cube trim {
  at = (4u, 0u, 0u); size = (2u, 8u, 2u); surface = skin.trim;
  collision { mode = exclude; }
}
cube post {
  at = (0u, 0u, 0u); size = (4u, 8u, 4u); surface = skin.post;
  collision {
    mode = proxy;
    box { from = (1u, 0u, 1u); to = (3u, 8u, 3u); }
  }
}
```

Measure each endpoint in `u` from the part's unrotated `at`. Every coordinate must
be finite and each `to` component must exceed its `from` component. The compiler
applies the pivot, scale, rotation, bone and placement once. Excluding every part
leaves an empty collider list. The visible bounds, picking, sockets, hit zones,
lights and opening motion still follow the authored geometry.

A regional world installs each prop that a structure places as a block, and a block cell holds at most
two boxes. A model with `profile = block` or with states is held to the boxes it states. For any other
model the world fits two boxes around its colliders.

### Painting a box face

Use a `patch` inside the cube. Look straight at the chosen local face from outside the box.
The first cell at `(0px, 0px)` is the top left. Columns run right and rows run down.
Each character names one native texel in the bound surface palette. A dot leaves the
underlying paint intact. Rotate the box after choosing these coordinates. The
compiler paints the chart before it extends the edge pixels into atlas gutters.

Use nonempty rows of equal width. The rectangle must fit on the face, with no
overlap even at transparent cells. `at` also accepts component parameters, so one
component can fit its drawing to heads of different sizes. For a changing patch, leave room in the atlas for each alternative. Give all variants the same dimensions and choose one as
`initial`. Use `expression` with the patch name in a motion. To delay the second
side of a lateral pair, give both patches the same name and variant keys, then
add `paired = second;` to the second patch and set `stagger` on the sweep.

**Complete source** showing a static mark, a timed signal and a raised stud.
Save as `mark.ashfox` and run `ashfox build mark.ashfox`. Remove the
`ambient` binding and the unused motion to keep the signal lit.

```ashfox
ashfox 1
model mark {
  import "std/core/palette/ramps" as ramps;
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  surface Ink {
    material = opaque;
    texture sheet {
      density = 1; atlas = (128px, 128px); background = b; background_alpha = 255;
      palette { b = ramp(#355473, ramps.cool); a = #ffc43b; w = ramp(#fdfbf0, ramps.warm); }
      chart shell { layout = box; fill = b; pattern ao { strength = 0.36; radius = 0.7u; } pattern gradient { to = w; axis = y; soft = 0.2; } }
      chart stud { layout = box; fill = w; pattern border { paint = b; width = 1px; edges = bottom; } }
    }
  }
  component Badge {
    requires rig rig : R;
    requires surface ink : Ink;
    bind bone root to rig.root;
    geometry {
      bone root {
        cube box {
          at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = ink.shell;
          patch mark { face = north; at = (1px, 2px); rows = ["a..", "aaw"]; }
          patch signal {
            face = north; at = (1px, 5px); initial = lit;
            variant lit { rows = ["www"]; }
            variant dark { rows = ["a.."]; }
          }
        }
        cube stud { at = (-3u, 4u, -5u); size = (2u, 2u, 1u); surface = ink.stud; }
      }
    }
  }
  motion pulse : R {
    purpose = action; loop = loop; duration = 2s; fps = 20;
    expression signal { at 0s = lit; at 1s..1.2s = dark; }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  motions = [ambient = pulse];
  use badge : Badge { rig = R; ink = Ink; }
}
```

`cube` sizes and `plane` sizes must be positive. A plane's `size` is a two
component unit vector and its `u_axis` and `v_axis` are distinct signed unit
axes. A bound geometry bone already receives its placement from the rig
binding, so do not add a competing `at`, `rotate`, or `pivot` to that
bone.

### Surface contracts and surfaces

A [style](../guides/models.md#reuse-a-chart-style) supplies reusable fields and patterns. A surface without a colon infers its own contract. A shared surface contract declares the named charts that geometry may use. Atlas
dimensions and chart `size` may be omitted for deterministic compiler
auto-inference and auto-packing from bound geometry dimensions, or specified
explicitly when an external layout must be locked.

**Snippet — a chart contract and concrete surface:**

```text
import "std/model/grain" as grains;

export resource Fur : surface_contract {
  chart body { layout = box;
    size = (16px, 8px);
    coverage = opaque;
  }
  material = opaque;
}

export surface warm_fur: Fur {
  material = opaque;
  texture atlas {
    atlas = (16px, 8px);
    background = shade;
    background_alpha = 255;
    palette {
      shade = #4a170f;
      coat = (#4a170f, #a83a1f, #e06b32);
    }
    chart body { layout = box;
      at = (0px, 0px);
      fill = coat;
    }
    grain grains.clustered { seed = 23; }
  }
}
```

Contracts can declare `box` or `flat` charts. Chart coverage defaults to opaque. Allowed values are `opaque`,
`binary`, or `optional`; material is `opaque`, `cutout`, or `double`. Texture
recipes declare a background, palette, and charts, with optional `grain`
(a [grain resource](textures.md#grain-resources) or `none`, overridable per chart or face) and `tone`
(`voxel` or `painterly`, applied to unlit `emissive` textures only). See
[model textures](textures.md) for patterns, face fills/mirroring, 3D contact AO,
and stamps.

### Colorways of one surface

In the textile example, three swatches share a rig, a component and one chart.
Build it from the repository root with
`ashfox build docs/examples/textile/.ashfoxworkspace`.

1. In the surface palette, write `fabric = ramp(yarn, ramps.cool); edge = ramp(hem, ramps.warm);`.
   The bare names `yarn` and `hem` request colors. You can also use a name as a
   single color or as a stop in a three-color tuple. Literals, qualified design
   fields and ramp profiles stay fixed on the surface.
2. Give each colorway one design, for example
   `export design Moss { yarn: color = #397463; hem: color = #e7e69a; }`.
3. In a component use, write `paint = bind(cloth.weave, dyes.Moss);`.
   Here `paint` is the required surface port. Import the surface and design
   modules as `cloth` and `dyes`, or use local declarations directly. Choose
   a different design in another use or model to change only the colors.

Supply exactly one design with a `color` field for each requested name.
A missing field, wrong type or second binding fails at the use. Equal colors
on the same surface share a baked texture. For a palette with no color roles,
assign the surface directly, as in `skin = warm_fur;`.

## 4. Rigs and skeletons

A rig contract gives joints their names, parent relationships, local frames,
allowed motion channels, and optional mirror partners. A skeleton implements
that contract by giving every joint a concrete rest origin and frame.

**Snippet — a rig and its skeleton:**

```text
export resource CreatureRig : rig_contract {
  joint root {
    parent = none;
    role = root;
    channels = (rotation, scale);
  }
  joint head {
    parent = root;
    role = head;
    channels = rotation;
  }
}

export skeleton CreatureSkeleton : CreatureRig {
  bind root {
    parent_origin = (0u, 0u, 0u);
  }
  bind head {
    parent_origin = (0u, 4u, 0u);
  }
}
```

Each joint declares `position`, `rotation`, and/or `scale` channels (for example
`channels = (position, rotation);`), plus optional `limits`, `chain`, `ik_limb`,
and `anchor` blocks. A joint may contain at most one `limits` block, and each
`pitch`, `yaw`, or `roll` range may appear once in that block.
A motion can only use channels allowed by its joint. `parent` and
`mirror` name joints (omit `mirror` or set `mirror = none;` when absent; identity `handedness = right` and `frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }` may be omitted). Frames
use signed orthogonal axes, and each skeleton bind supplies its rest `parent_origin`
and any non-identity frame explicitly.

For a rigid part controlled by a world placement, declare `leaf = hinge_x;`
on its rig joint. Choose `hinge_x`, `hinge_y`, or `hinge_z` with the `rotation`
channel, or `slide_x`, `slide_y`, or `slide_z` with `position`. The axis is local
to the closed skeleton bind. Use a required child joint without child joints,
and put the moving geometry on that bone. The joint ID becomes the local leaf ID.
A placement rig uses the game's pose samples in a regional world. Standalone
exports keep the authored clips.

Declare what each joint does with `role`. Use `role = hips;` for the pelvis and
`upper_limb`, `lower_limb` or `end_limb` for limb segments. Set `limb` to `arm`,
`leg`, `wing` or `tentacle` and supply `side = left;` or `side = right;`. For
four-legged rigs, distinguish the two pairs with `pair = front;` or `pair = back;`.
To retarget proportions, write `skeleton Short : Rig from Reference { ... }`.
Both skeletons implement the same contract. The reference supplies the original
hip height and arm and leg chain lengths. Each skeleton still binds its own joints.
On the root, `locomotion = quadruped;` enables quadruped gait checks. A held joint uses
`role = prop; attachment = held;`.

Use `role = grip;` or `role = armor;` for equipment. Use `role = effect;` for
an effect origin and `role = support;` for the moving target socket of a
two-handed item. On a grip socket, `chain = arm_r; assist = off_hand;` names the
ordered chain and the grip socket that follows the equipped item. Bind the other
socket to its own chain, for example `chain = arm_l;`. Only equipment sockets accept attachments. Armour metadata
names a slot declared by the host rig. For a standalone item, place a
`WeaponGripAnchor` from `std/core/hook/combat` at the main grip. Its nonzero
`normal` points along local +Z, opposite the forward direction. Mark the solid
that must touch the grip with `grip_contact = true;`.

A body marks each palm with `grasp = true;` on its box. The centre of that box is
the hand's grasp, in the same coordinates as its geometry. The hand's `held`
joint sits there, geometry bound to that joint moves with it, and the hand's grip
sockets are measured from it. A hand without a marked palm uses the skeleton
bind of its held joint, or the mirrored bind of the other hand. Author a held
item with its origin at the grip centre. A guarded blade puts the guard on the
upper face of the fist. The standard bows are the exception: their origin is the
arrow axis, and the grip centre is 2u below it.

A skeleton bind uses **`parent_origin`**, measured in the parent joint's frame.
A root uses the model frame. If an unrotated torso is at `y = 13u` and its
shoulder should be at model `y = 19.5u`, bind the shoulder with
`parent_origin = (6.5u, 6.5u, 0u)` for a shoulder at model `x = 6.5u`.
The parent frame rotates or reflects this offset before placing the child.
The ambiguous skeleton property `origin` is rejected; it has no alias.
Geometry `at` and socket-frame `at` keep their own documented spaces.

### Held part poses

In a model's `states` block, give each local name a distinct integer code from 0 to 15. Each state sets every rigid `leaf` joint (1 to 16 parts) once. Use the local axis declared on the joint, with zeroes on the other two axes. Rotations range from −180 to 180 degrees and slides from −256u to 256u relative to the skeleton bind. Both `initial` and a locator's `state = "open";` must refer to declared states. Omit `clip` and `time` on that locator.

A `transition` connects two different states in one direction. Its optional `duration` ranges from 0 to 10 seconds and defaults to zero. An undeclared direction snaps silently. Linear interpolation follows the authored numbers, so −170 to 170 degrees passes through zero. A reversal starts at the displayed pose and takes the full duration of its own edge. The model holds its destination until the next change.

Use at most one `sound` and one `vfx` per edge. Both refer to one-shot game pack IDs. They start at the model root in declaration order once per successful change. Initial binding, repeated input, failure, seeking, restoration and interpolation completion are silent. The compiler rejects duplicate names, codes and edges, invalid joints or units and unknown states. Pack publication rejects missing or looping cues.

Save these models as `spruce_chest.ashfox` and `signal_panel.ashfox`. Use `hinge_creak` and `latch_clack` from `std/asset/furniture` and `spark` from the Quay example's `devices` folder. Import one-shot units into a world pack under the IDs named by transitions. A game pack that includes `std/asset/furniture/spruce_chest` must provide the one-shot sounds `hinge_creak` and `latch_clack` under those IDs. The panel snaps silently from 5 back to 2.

```ashfox
ashfox 1
model spruce_chest {
  import "std/model/prop/container" as chest;
  import "std/asset/furniture/finishes" as finishes;

  traits { tags = [chest, storage]; access = [north]; activities = [store]; contact = wood; }
  anchor use_point : std.station { at = (0u, 10u, 0u); facing = north; station_kind = "store"; }
  component SpruceChest {
    requires rig rigging : chest.ChestRig;
    requires surface skin : finishes.SpruceChestFinish;
    requires surface joinery : finishes.ChestLidFinish;
    bind bone root to rigging.root;
    bind bone lid to rigging.lid;
    geometry {
      bone root {
        cube base { collision { mode = proxy; box { from = (0u,-1u,-1u); to = (18u,6u,10u); } } at = (-9u, 1u, -5u); size = (18u, 1u, 9u); surface = skin.spruce1; }
        cube frontFoot { collision { mode = exclude; } at = (-9u, 0u, -5u); size = (3u, 1u, 2u); mirror_x = frontFootRight; surface = joinery.foot; }
        cube rearFoot { collision { mode = exclude; } at = (-9u, 0u, 3u); size = (3u, 1u, 2u); mirror_x = rearFootRight; surface = joinery.foot; }
        cube bodyBand { collision { mode = exclude; } at = (-7u, 2u, -6u); size = (1u, 5u, 1u); mirror_x = bodyBandRight; surface = joinery.bodyBand; }
        cube boxFront { collision { mode = exclude; } at = (-8u, 2u, -5u); size = (16u, 5u, 1u); surface = skin.oak1; }
        cube boxBack { collision { mode = exclude; } at = (-8u, 2u, 3u); size = (16u, 5u, 1u); surface = skin.oak1; }
        cube boxLeft { collision { mode = exclude; } at = (-8u, 2u, -4u); size = (1u, 5u, 7u); surface = joinery.end; }
        cube boxRight { collision { mode = exclude; } at = (7u, 2u, -4u); size = (1u, 5u, 7u); surface = joinery.end; }
        cube skirtBack { collision { mode = exclude; } at = (-8u, 7u, 3u); size = (16u, 2u, 1u); surface = joinery.trim; }
        cube hingeRail { collision { mode = exclude; } at = (-9u, 9u, 3u); size = (18u, 1u, 1u); surface = joinery.rail; }
        locator store {
          role = "cargo"; at = (0u, 2u, -2u);
          capacity = (14u, 5u, 4u); load = (4u, 3u, 4u);
          entry = (0u, 16u, 0u); exit = (0u, 16u, 0u);
          state = "open";
        }
      }
      bone lid {
        cube skirtFront { collision { mode = exclude; } at = (-8u, 7u, -5u); size = (16u, 2u, 1u); surface = joinery.trim; }
        cube skirtLeft { collision { mode = exclude; } at = (-8u, 7u, -4u); size = (1u, 2u, 7u); surface = joinery.trimEnd; }
        cube skirtRight { collision { mode = exclude; } at = (7u, 7u, -4u); size = (1u, 2u, 7u); surface = joinery.trimEnd; }
        cube lining { collision { mode = exclude; } at = (-9u, 9u, -5u); size = (18u, 1u, 8u); surface = joinery.lining; }
        cube lid { collision { mode = proxy; box { from = (-2u,-3u,-2u); to = (16u,1u,8u); } } at = (-7u, 10u, -4u); size = (14u, 1u, 8u); surface = joinery.top; }
        cube lidBand { collision { mode = exclude; } at = (-7u, 7u, -6u); size = (1u, 3u, 1u); mirror_x = lidBandRight; surface = joinery.lidBand; }
        cube lock { collision { mode = exclude; } at = (-1u, 7u, -6u); size = (2u, 3u, 1u); surface = skin.brass1; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = chest.ChestSkeleton;
  states {
    initial = closed;
    state closed = 0 { lid.rotation = (0deg,0deg,0deg); }
    state open = 1 { lid.rotation = (86deg,0deg,0deg); }
    transition closed to open { duration = 0.5s; sound = "hinge_creak"; }
    transition open to closed { duration = 0.35s; sound = "latch_clack"; }
  }
  use body : SpruceChest { rigging = chest.ChestRig; skin = finishes.SpruceChestFinish; joinery = finishes.ChestLidFinish; }
}
```

```ashfox
ashfox 1
model signal_panel {
  import "std/asset/furniture/finishes" as finishes;
  resource SignalRig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint panel { parent = root; role = prop; leaf = slide_x; channels = position; }
  }
  skeleton Frame : SignalRig {
    bind root { parent_origin = (0u,0u,0u); }
    bind panel { parent_origin = (0u,1u,0u); }
  }
  component Signal {
    requires rig frame : SignalRig;
    requires surface skin : finishes.SpruceChestFinish;
    bind bone root to frame.root;
    bind bone panel to frame.panel;
    geometry {
      bone root { cube stop { collision { mode = exclude; } at = (-8u,1u,-2u); size = (1u,2u,4u); surface = skin.spruce1; } cube rail { collision { mode = proxy; box { from = (0u,0u,0u); to = (16u,1u,4u); } } at = (-8u,0u,-2u); size = (16u,1u,4u); surface = skin.oak1; } }
      bone panel { cube sign { at = (-7u,1u,-1u); size = (6u,8u,2u); surface = skin.brass1; } }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Frame;
  states {
    initial = docked;
    state docked = 2 { panel.position = (0u,0u,0u); }
    state raised = 5 { panel.position = (8u,0u,0u); }
    transition docked to raised { duration = 0.25s; sound = "latch_clack"; vfx = "spark"; }
  }
  use body : Signal { frame = SignalRig; skin = finishes.SpruceChestFinish; }
}
```

The manifest model and GLB `extras.ashfox` carry the same `states` table. In Three.js, call `await runtime.bindStates(id, root)` on the loaded model root, then use `change(code)`, `update(seconds)` and `seek(code)`. In Bevy, pass an `Arc<ModelStates>` and a joint ID to entity lookup to `animation::AshfoxStateBinding::bind(world, root, table, resolve)`. Pass `world` first on the same three methods. Rebinding the same root silently restores the initial pose relative to the original joint transforms.

## 5. Motions

A motion names the rig contract it animates. Tracks address one joint and one
supported channel: `position`, `rotation`, or `scale`.

**Snippet — a rest-space relative rotation motion:**

```text
export motion idle : CreatureRig {
  purpose = rest;
  duration = 1s;
  fps = 20;
  loop = loop;
  track head.rotation {
    key 0s = (0deg, 0deg, 0deg) linear;
    key 0.5s = (0deg, 4deg, 0deg) linear;
    key 1s = (0deg, 0deg, 0deg) linear;
  }
}
```

Motion properties:

- `duration` is a positive number of seconds.
- `fps` is an integer from `1` through `240`.
- `loop` is `once`, `loop`, or `hold_on_last_frame`.
- `rest_relative` defaults to `true`.

Key times must be within the duration and strictly increasing. Each key ends
with an interpolation curve name (`linear`, `step`, `smooth`, `ease_in`,
`ease_out`, `ease_in_out`, `cubic`, `snap`, `anticipate`, `overshoot`, `bounce`,
`elastic`, or `catmullrom`) and optional curve arguments.

Position keys use `vec3<unit>` offsets, rotation keys use `vec3<degree>` values
(baked with quaternion-native SLERP interpolation), and scale keys use positive
`vec3<ratio>` values such as `(1, 1, 1)`; the target rig joint must allow the
corresponding channel. Motions also support `wave`, `pose`, `at ... pose`,
`layer`, `expression` (facial slot timelines), `ik` (`foot_lock`), `secondary` (`chain`/`joint`), combat operations
(`squash`, `smear`, `hitstop`, `recoil`), and `cue` (`sound`, `vfx`, `event`).

### Sharing a pose across motions

Declare a `pose` beside the motions in a module or model, and add `export` to
share it across modules. Give it the same rig contract as each motion that uses
it. A motion or layer can key that pose by local or qualified name, with its own
timing and curve. Keep a pose used by just one motion inside that motion. Local
and shared pose names must be distinct.

An omitted channel stays absent. Writing a zero rotation explicitly keys the
rest rotation. Here the arm rises in one clip and stays raised in the next.

```text
ashfox 1
module signals {
  import "std/model/rig/biped" as biped;
  pose raised : biped.BipedRig { right_arm.rotation = (60deg, 0deg, 0deg); }

  export motion signal : biped.BipedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    pose low { right_arm.rotation = (0deg, 0deg, 0deg); }
    at 0s pose low smooth;
    at 1s pose raised smooth;
  }
  export motion hold : biped.BipedRig {
    purpose = action; duration = 1s; fps = 30; loop = loop;
    at 0s pose raised smooth;
    at 1s pose raised smooth;
  }
}
```

### Sharing tracks across rigs

Declare a `tracks` group in a module or model to hold rig-independent keyframe
tracks keyed by symbolic slot names. Export it to share across modules. Inside
a motion or layer, use `bind <tracks> { slot = joint; ... }` to map every slot
explicitly onto joints of the motion's rig. Missing slot bindings, unknown
slots, invalid rig targets, or duplicate channels fail compilation.

```text
ashfox 1
module wing_beats {
  import "std/model/rig/winged" as bird;
  import "std/model/rig/winged_quadruped" as drake;

  tracks sweep {
    track wing_l.rotation {
      key 0s = (0, 0, -10deg) smooth;
      key 1s = (0, 0, 10deg) smooth;
    }
  }

  export motion bird_sweep : bird.WingedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    bind sweep { wing_l = left_wing; }
  }
  export motion drake_sweep : drake.WingedQuadrupedRig {
    purpose = action; duration = 1s; fps = 30; loop = once;
    bind sweep { wing_l = wing_l; }
  }
}
```

## 6. Assembly

A `model` unit selects one concrete skeleton, zero or more distinct motions (`motions = [...]`),
and one or more component instances directly in its body. It also sets the fixed density and
forward direction used by the model.

**Snippet — selecting a skeleton, motions, and component:**

```text
model fox {
  settings { density = 16; forward = north; profile = creature; }
  skeleton = CreatureSkeleton;
  motions = [idle = idle, walk = walk];
  use body : CreatureBody {
    skeleton = CreatureRig;
    skin = warm_fur;
  }
}
```

`density` is currently `16`; `forward` is `north`, `south`, `east`, or
`west`. The optional `profile` (`creature`, `prop`, or `block`) declares the
asset quality audit rubric weighting used by `ashfox check` and identifies the collider profile.
The compiler emits bone-local boxes and convex hulls in `.hooks.json` and the game
manifest. Regional placements use the indexed `spatial.json` product.
Optional `crowd = true;` (with optional `crowd_fps = 30;`, range `1..120`) bakes
every skinned animation clip into a deterministic little-endian RGBA16F 3x4 affine
Bone Animation Texture (`<name>.bat.bin` + `<name>.bat.json`) for GPU-instanced
crowd playback via `createCrowd()` (zero overhead on models without `crowd = true`).
One model's BAT is limited to 16384 texels per axis (3 texels per skin joint across,
one row per baked frame of every clip down) and 64 MiB in total; export fails with a
diagnostic above either limit, so lower `crowd_fps`, clip durations, clip count, or
animated joints.
A `use` creates a named component instance and binds every required
port. The `skeleton` property names the concrete implementation.
The `use` block's rig-port binding names the matching rig contract. A model may select
actions in `motions = [walk: stride = moves.step, patrol = moves.step, idle: rest]`.
The left side is the gameplay action used by previews and players. A reference binds a motion on
the skeleton's nominal rig and takes its declared purpose. An explicit purpose must match.
A purpose alone selects exactly one eligible local motion or explicitly referenced export.
Aliases such as `patrol` share one baked track with `walk`. Omit the assignment for a static model.
GLB animation names are clip IDs. The animation extras list `ashfoxActions` and `ashfoxLabel`.
Game manifest entries and crowd rows link each action to its `clipId`.

For socket-anchored parts, declare explicit socket contracts and connect
provider and required endpoints in the assembly. Connections are written
`provider.port -> required.port`; Ashfox does not infer attachments from
nearby geometry.

**Snippet — explicit socket connection:**

```text
connect body.hand -> shield.mount;
```

### Authoring conventions & hygiene

Compile-time checks enforce clean modular `.ashfox` source structure across every
standalone entry and workspace:

- `asset.unused-import` — remove imported module aliases that no declaration references.
- `asset.unused-declaration` — remove dead local declarations in an entry or unused private helpers in a module.
- `asset.texture.unused-stamp` — apply every declared `stamp` on at least one chart face or remove it.

## Complete source

The following is a complete one-file source for a small animated cube. It is
intentionally compact; use the sections above or the [precision modeling
guide](../guides/precision-modeling.md) when you need larger geometry, shared
dimensions, or pixel anchors.

**Complete source — `sample.ashfox`:**

```ashfox
ashfox 1
model sample {
  import "std/model/grain" as grains;
  export resource SampleRig : rig_contract {
    joint root {
      parent = none;
      role = root;
      channels = rotation;
    }
  }
  export skeleton SampleSkeleton : SampleRig {
    bind root {
      parent_origin = (0u, 0u, 0u);
    }
  }
  export resource Skin : surface_contract {
    chart base { layout = box; size = (16px, 4px); coverage = opaque; }
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    chart cap { layout = box; size = (12px, 3px); coverage = opaque; }
    material = opaque;
  }
  export surface red: Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px);
      background = bg;
      background_alpha = 255;
      palette {
        bg = #2e201b;
        shade = (#301f19, #4d3228, #70493a);
        stone = (#35353d, #565663, #828291);
        body = (#7d2417, #c94f2a, #ef8141);
        gold = (#7a5214, #c98f28, #ffcf5c);
        eye = (#b89e78, #fff2d6, #ffffff);
      }
      stamp crest { size = (4px, 3px); rect gold { at = (1px, 0px); size = (2px, 3px); fill = gold; } dot gold_2 { at = (0px, 1px); mirror = x; fill = gold; } }
      chart base { layout = box;
        at = (0px, 0px); fill = stone; grain = grains.clustered;
        pattern border { paint = shade; width = 1px; edges = bottom; }
        pattern ao { strength = 0.4; radius = 0.7u; }
      }
      chart body { layout = box;
        at = (16px, 0px); fill = body; grain = grains.soft;
        pattern gradient { from = shade; to = body; axis = y; space = model; soft = 0.15; }
        pattern ao { strength = 0.35; radius = 0.6u; }
        face north { stamp crest { at = (0px, 0px); protect = true; } }
      }
      chart cap { layout = box;
        at = (0px, 16px); fill = gold; grain = none;
        pattern border { paint = eye; width = 1px; edges = top; }
        pattern ao { strength = 0.35; radius = 0.6u; }
      }
      grain grains.clustered { seed = 23; }
    }
  }
  export component Body {
    param dimensions: vec3<unit>;
    requires rig skeleton: SampleRig;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube base { at = (-3u, 0u, -3u); size = (6u, 2u, 2u); surface = skin.base; }
        cube body {
          at = (-2u, 2u, -2u);
          size = dimensions;
          surface = skin.body;
        }
        cube cap {
          at = (-2u, 6u, -2u);
          size = (4u, 1u, 2u);
          surface = skin.cap;
        }
      }
    }
  }
  export motion idle : SampleRig {
    purpose = rest;
    duration = 1s;
    fps = 20;
    loop = loop;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (0deg, 4deg, 0deg) linear;
      key 1s = (0deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = SampleSkeleton;
  motions = [idle = idle];
  use body : Body {
    dimensions = (4u, 4u, 4u);
    skeleton = SampleRig;
    skin = red;
  }
}
```

## 7. Static `for` unrolling and `variant` matrices

Inside `model`, `structure`, `vfx`, and `sprite`, static `for <ident> in <start>..<end> { ... }` unrolls half-open integer ranges `[start, end)` deterministically at compile time with `${ident}` identifier interpolation (`cube seg_${i}`) and unit-suffixed integer arithmetic (`(i * 4)u`, `(32 - (i / 3) * 2)b`). Loops enforce fail-closed safety budgets of `MAX_STATIC_FOR_ITERS = 128` iterations per loop and max nesting depth `3`; non-constant bounds, negative identifier interpolations, or budget overflows fail compilation.

Inside a `model` unit, `variant <name> { key = value; ... }` declarations elaborate into separate compiled entries (`<modelId>_<variant>`) with per-variant bindings substituted into `use` arguments, `surface` slots, and hooks while sharing unchanged modules, geometry, textures, and motions cleanly.

```text
model traveler {
  use body : kit.TravelerBody { shoulder_scale = body_scale; skeleton = biped.BipedRig; skin = chosen_skin; }
  variant frost {
    body_scale = 1.2;
    chosen_skin = skins.frost_skin;
  }
}
```

## 8. Bone hitzones, damage states, and armor sockets

Models support bone-bound combat hitzones, progressive damage state metadata, and modular armor sockets:

- **`hitzone <id>`** binds a `box` (default), `capsule`, or `sphere` to a skeleton `bone`. Declare shared zones inside the `rig_contract`. A model can add a new ID or replace a matching declaration in full. Each ID must be unique within its scope. Omitted fields reset to their defaults, including `tag` (the ID) and `multiplier` (1). A positive multiplier and a tag such as `weakpoint` are metadata only. The compiler exports zones in `.hooks.json`, `manifest.json`, and glTF `hitzone_<id>` nodes.
  Each resolved bone must exist on the selected skeleton. Only visible parts attached directly to that bone determine the fit. For example, a compact arm may have all its geometry on the upper arm. The model then inherits the upper arm zone and omits the empty forearm zone. Explicitly declaring a zone on that empty forearm is an error.
- **Damage states**: declare `state = intact | damaged | destroyed;` inside `variant <name> { ... }` (optionally with `break_vfx = "...";` and `break_sound = "...";`) to elaborate multi-state destructible/damaged entries (`<modelId>_damaged`, `<modelId>_destroyed`) consumable by runtime `setDamageState(state)`.
- **Armor & gear kits (`std/model/armor/*`)**: socket contracts such as `HeadHelmSocket` (`head_helm` in `std/model/armor/helm`), `std/model/armor/cuirass`, and `std/model/armor/shield` plug cleanly into `equip(socket, assetId)` at runtime.

```text
hitzone head { bone = head; shape = box; multiplier = 2.5; tag = headshot; }
hitzone torso { bone = torso; shape = capsule; multiplier = 1.0; tag = body; }

variant damaged {
  state = damaged;
  break_vfx = "vfx.splinter";
  break_sound = "sfx.crack";
}
```

## 9. Model GLB budgets

Set `budget_profile` in `settings` to request a larger GLB budget. For the two rigged profiles, the compiler
measures the longest axis of the visible rest bounds in metres. It counts distinct
rig joints with a role that directly carry visible geometry. Empty joints, sockets
and repeated parts on one joint cannot increase that count. Both minima must hold
on a valid skeleton. The exported mesh must be skinned.

| Selection              | Minimum span | Minimum joints | Near triangles | Encoded GLB | Near draws (skinned) | Middle / near triangles | Far triangles | Far draws | Estimated GPU memory |
| ---------------------- | -----------: | -------------: | -------------: | ----------: | -------------------: | ----------------------: | ------------: | --------: | -------------------: |
| Omitted, prop or block |            — |              — |          2,000 |     192 KiB |                4 (2) |                     65% |     60 target |         1 |                    — |
| Omitted, creature      |            — |              — |          1,500 |     384 KiB |                4 (3) |                     55% |     60 target |         1 |                    — |
| `rigged_medium`        |        1.5 m |              8 |          2,304 |     384 KiB |                    3 |                     55% |            60 |         1 |                    — |
| `rigged_large`         |          2 m |             20 |          3,456 |     512 KiB |                    3 |                     55% |            60 |         1 |                    — |
| `vehicle`              |            — |              — |         24,576 |     768 KiB |                4 (4) |                     55% |           512 |         1 |               96 MiB |

File size covers animation, embedded textures and all levels of detail in one GLB.
Explicit profiles enforce the far triangle cap. Omitted profiles skip the middle
ratio check at 60 near triangles or fewer. Check and build reject ineligible and
over-budget requests without switching tiers.

Use `profile = prop; budget_profile = vehicle;` for one large, mostly rigid
assembly moving under a single root. Rotors and gates may animate independently.
There is no joint minimum. Character joints, crowd playback, stationary states,
handheld equipment and armor declarations are incompatible. Both middle and far
meshes are required. Estimated residency sums width × height × 4 bytes × 1.33
for each image, including mipmaps, plus distinct geometry buffer views. Unresolved
image dimensions fail the check.

Give each deck and gate volume a stable `std.hitbox` ID. Set `bone` to its joint
and use finite bone-local coordinates with `from` below `to` on every axis.
The GLB retains `hitzone_<id>` nodes and the hooks file carries `colliders.hitzones`.
Pass the sampled pose and instance matrix to Three.js `hitzonesAt` or Bevy
`hitzones_at` to get world transforms independently of the visible mesh.

These complete sources use a workspace with `"libraries": [{"name":"std"}]`.
The courier spans 2.06 m and uses 17 joints. The tracker spans 2.15 m and uses
23 joints. Try `rigged_large` on the courier to see the joint-count diagnostic.

```ashfox
ashfox 1
model courier {
  import "std/model/rig/biped" as rig;
  import "std/model/anatomy/human_body" as human;
  import "std/model/anatomy/expedition" as kit;
  import "std/model/face/expressions" as rest;
  import "std/model/face/portrait" as portrait;
  import "std/model/motion/humanoid/locomotion" as travel;

  settings { density = 16; forward = north; profile = creature; budget_profile = rigged_medium; }
  skeleton = rig.BipedSkeleton;
  motions = [ambient = rest.biped_rest, walk = travel.biped_walk, run = travel.biped_run];
  use body : human.HumanBody {
    skeleton = rig.BipedRig; skin = kit.uniform; complexion = bind(kit.complexion, kit.Duelist);
  }
  use hair : portrait.Haircut { frame = rig.BipedRig; paint = bind(kit.complexion, kit.Duelist); }
  use face : portrait.Face { frame = rig.BipedRig; paint = kit.duelist_face; }
}
```

```ashfox
ashfox 1
model tracker {
  import "std/model/rig/quadruped" as rig;
  import "std/model/anatomy/quadruped_body" as coat;
  import "std/model/face/creature" as creature;
  import "std/model/face/expressions" as rest;
  import "std/model/motion/quadruped" as travel;

  settings { density = 16; forward = north; profile = creature; budget_profile = rigged_large; }
  skeleton = rig.QuadrupedSkeleton;
  motions = [ambient = rest.quadruped_rest, walk = travel.quad_walk, sniff = travel.quad_sniff];
  use body : coat.CanineBody {
    skeleton = rig.QuadrupedRig; skin = coat.wolf_coat;
    ear_height = 1.25; tail_fluff = 1.25;
  }
  use head : creature.Hound { frame = rig.QuadrupedRig; paint = coat.wolf_head; }
}
```
