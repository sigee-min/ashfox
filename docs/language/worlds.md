# World syntax

A world can mix fixed positions with streets, buildings and objects placed by the planner.

You write a terrain, zones, paths, plazas, structures and things. You give a seed.
The same source and seed always give the same world.

## Your first world

This world uses std packs only, so one file is enough. Save it as `assets/worlds/hamlet.ashfox`.

```ashfox
ashfox 1
world hamlet {
  import "std/world/terrain/landscapes" as land;
  import "std/world/surface/paths" as paths;
  import "std/world/prop/countryside" as plants;
  import "std/world/actor/folk" as folk;
  seed = 7;
  block = 1m;
  eye_above = 16m;
  travel = (128m, 128m);
  projection_scale = 1273;

  terrain ground { preset = land.open_plain; size = (128m, 128m); }
  zone core { on = ground; scale = small; density = paths.village; loops = 0; civic = green; walk_width = 2; walk_surface = paths.country_lane; }
  path spine { in = core; rank = local; street = paths.lane; surface = paths.country_lane; }
  plaza green { in = core; size = (9b, 9b); style = paths.clearing; links = [spine]; }
  populate trees { in = core; use = plants.oak; count = 12; }
  populate villagers { in = core; use = folk.villager; count = 6; }

  preview map { camera = top; size = (1024, 1024); }
}
```

Draw the map:

```sh
npx --no-install ashfox render assets/worlds/hamlet.ashfox --view map --output map.png
```

You see a lane with lamps, a stone square by a pond and oaks on a green plain.
Now change `count`, `spacing` or `seed` and draw again.

## Units

- `b` is a block. `m` is a metre. `block = 1m;` sets the size of a block.
- `x` points east. `z` points south. `(0, 0)` is the middle of the terrain.
- Write `at` and `frame` together. `frame = terrain` measures from the middle of the terrain.

## Blocks of a world

A world needs `seed` and `block`. Each 64 m tile must fit a whole number of 16-block bricks along each side. For example, a 4 m block gives one brick per side and a 2 m block gives two.
`look` and `audio` take a pack export each. Every block needs its own name.

`water` takes the alias of an imported module of water presets: `import "./bay.ashfox" as bay;`
with `water = bay;`. The world then takes that whole module, presets and `derive` rules, and nothing
from the default one. Preset names belong to the module, and it must derive a preset for every body
of water that does not name one. Other worlds keep the workspace default.

A world that you build or render also states which views it serves. The ground goes on far enough
that no such view shows where it ends.

- `eye_above` is the greatest height of a camera over the ground or water under it. A walker on a
  roof counts.
- `travel` is the width and depth that cameras move in, about the middle of the terrain. It covers
  the terrain.
- `projection_scale` is the greatest value of picture rows / (2 × tan(vertical field of view / 2)).
  1080 rows at 46 degrees give 1272.2, so write 1273.

### terrain

Give every terrain a name, a `preset` and a `size`. One terrain without `priority` sets the world bounds, sea level and reference frame.

Add named `volume` blocks to the terrain to build an arch, a ledge or a detached island.
Each box includes `low` and excludes `high`. Write X and Z in whole blocks from the terrain
centre and Y in half-block steps relative to its datum and vertical offset. Keep the box
inside the terrain footprint. The final Y endpoints must fit signed 16-bit half-block ticks.

```ashfox
ashfox 1
world high_pass {
  import "std/world/terrain/landscapes" as land;
  seed = 7;
  block = 1m;
  eye_above = 64m;
  travel = (128m, 128m);
  projection_scale = 1273;
  terrain ground {
    preset = land.open_plain;
    size = (128m, 128m);
    volume ridge { op = union; low = (-12b, 5b, -4b); high = (12b, 20b, 4b); }
    volume gate { op = subtract; low = (-4b, 6b, -5b); high = (4b, 16b, 5b); }
    volume ledge { op = union; low = (10b, 17.5b, -4b); high = (19b, 20b, 4b); }
    volume island { op = union; low = (-8b, 34b, -8b); high = (8b, 40b, 8b);
      noise = 1b; period = 4b; }
  }
  preview pass {
    camera = perspective; at = (0m, 14m, 45m); target = (0m, 18m, 0m);
    size = (1280, 720);
  }
}
```

The preset supplies the starting solid. In written order, `union` adds a box, `subtract`
cuts it out and `intersection` keeps only the part inside it. A box inherits the terrain
materials. Each upward face starts a fresh soil band and exposed undersides use rock.
Roads follow the ground connected to the base, so they pass under the arch.

Use `noise` and `period` together to roughen a box inside its bounds. The amplitude takes
half-block steps from zero to 16384 blocks. The period is 1 to 1024 whole blocks. The
world seed and volume name determine the noise. Renaming a box keeps its place in the order.

#### Fill a basin or feed a waterfall

A terrain volume with `op = fill` names a body of water. Its `low` and `high` bound
the connected space after the solid operations. The top is the waterline.
Floors separate stacked lakes even where their footprints coincide. A waterfall
can cross air. Give it an `outlet` at its foot, as in the `traverse` example.

```text
volume pool { op = fill; body = lake; low = (-92b, 3b, 24b); high = (-80b, 6b, 39b); }
volume falls { op = fill; body = waterfall; outlet = pool; low = (-88b, 6b, 30b); high = (-84b, 32b, 32b); }
```

Omit the outlet to seal a basin. Use `open` at a domain edge or name a touching
fill at the same or a lower level. Links cannot form cycles. At an overlap the lower
waterline wins, then the volume name. An authored fill takes priority over drainage.

A `body` uses its usual water preset unless you select one. For a molten flow use
`preset = magma`, `material = campfire` and optionally `effect = heat`. Only the
emissive block supplies light. The effect is a contact label for the host.
A weighted terrain source may name the same fill and body with another preset.
The profile with the largest accumulated weight across the connected footprint
wins, with the profile name breaking ties.

For a vertical probe in metres call `spatial.mediumAt(origin, height, previous)`
in Three or `SpatialWorld::medium_at` in Bevy. Pass the previous medium to keep
contact across tile boundaries. The result gives `dry`, `surface` or `submerged`,
the fraction inside the dominant volume, and ordered enter, stay and exit events.
A switch exits the old volume first. Clear the previous medium after restore.
An unloaded leaf returns no sample. An edit that would open a wet wall without
a matching rebuilt extent returns `unavailable` and keeps the previous revision.

#### Cut a route

Use a named `volume` with `op = subtract` and `shape = sweep` on the domain terrain.
For a route that starts in daylight and enters a hillside, set `headroom` above the
hill at the first control and lower it to the tunnel height at the last control.
In the `traverse` example,
`sound` meets the sea, `passage` runs under the plain and `fork` joins `gorge`.

- Write matching lists of 2 to 16 controls for `axis_x`, `axis_z`, `width`,
  `floor` and `headroom`. Use whole blocks. Coordinates follow the same frame as
  `low` and `high`. The width is a radius. The floor sets the grade, and the cut
  ends at floor plus headroom. Keep bends, ends and the whole lining inside the bounds.
- For sloping banks, add `depth` from rim to floor and `bank` from 0 to 1, the
  fraction of each radius taken up by the slope. A zero bank leaves a vertical wall.
  An optional positive `falloff` exponent up to 16 shapes the rise. The default is 1.
  These lists have one value per control. Depth cannot exceed headroom.
- `fade` raises the floor by the incision depth at each end, tapering over the given
  number of blocks along the axis. The two fades must fit without overlap. A sweep
  with vertical walls can use `depth` with `fade` alone. Optional `lining` adds a
  solid shell in half-block steps before the cut. Later cuts can open branches.
- For an ellipsoid, vertical cylinder or flat-bottomed vault use `shape = chamber`,
  `shaft` or `dome` with the bounding corners. A `landing` is a flat-topped union
  with a tapered underside and no noise. Use `op = protect` for rock that must
  remain solid after every cut and intersection. The default shape is `box`.

#### Join a passage to a door

Give a sweep both `start` and `end` to require a walk in both directions. Each
endpoint names a rectangular subtraction with an `outward` face, another sweep's
`.start` or `.end`, or the `std.entry` anchor of one placed structure. For example,
`start = sill; end = dungeon.gate;` joins the sill to the lower door in Traverse.
The last axis cell stands one cell outside the centre of the opening, at the same
floor height. The sweep faces into the opening and owns the approach and arch.
The structure supplies its door. Set `lanes` for clear width and `clearance` for
headroom. Defaults are one cell and two blocks. A step needs this space above
the higher floor on both sides.

#### Choose a support

Use a top-level declaration such as `at marker { use = k.post; position = (-16.25m, 7m, 2m); facing = east; }`.
Import a pack that exports the block, prop, actor or structure. Use signed triples with
`m` or `b` on all three coordinates, measured from the terrain centre, Y up.
Face north, east, south or west. Loose assets use their footprint centre in X and Z
and a half-block elevation. Structures address their first cell in X and Z and
their ground datum in Y. Structures, grid fixtures and crossed blocks require whole block coordinates.

The planner reserves these footprints in name order before filling zones. A floor
must support the footprint at that height. Use `mount = floating` to suspend a
loose asset or structure. Overlap, missing support and crossing the domain edge
fail at the declaration. The planner never shifts the requested point. A grid
fixture occupies an ordinary editable cell. Removing one cell leaves its neighbours intact.

Give one structure `count = 1` and a world origin `at = (x, y, z)` in blocks. X and Z
locate local cell (0, 0). Y sets the local ground datum. `turn` rotates from south
toward east in quarter turns. The footprint must fit its zone. Omit `front` and `side`.

The default `mount = floor` requires a bearing surface under the structure.
For a terrain floor, use `support = water` to match the waterline at Y or
`support = shore` to straddle dry ground and water up to one block below Y.
Use `ceiling` for downward growth or `north`, `east`, `south`, `west` for the
outward normal of a wall. Carve space before placing a cellar. `clearance` adds free
height above the asset, below a ceiling mount, or on both sides of a floating asset. A search such as `search = (-2b, 3b)`
tries faces within those signed offsets from Y, nearest first and lower first on ties.
Without a search the height must match exactly. Name one supporting placement with
`owner` to stand on its roof or hang from its wall. Cycles and ambiguous owners fail.

```text
place orchard {
  in = keep; use = p.garden; count = 1;
  at = (-45b, 43b, -2b); owner = citadel;
}
place skywalk {
  in = keep; use = p.deck; count = 1; join = bridge;
  start = outpost.gate; end = citadel.gate; clearance = 2b;
}
```

For a free transform write `mount = floating` with `at`. Omit `owner`, `support` and
`search`. Bounds and clearance still apply. A failed search stops the build.

A join takes the place of `at` and `turn`. Give `start` and `end` as `place.socket` names
of exterior entries. The planner aligns the part's +Z axis and repeats it to fill
the gap exactly. Use `bridge` or `hanging` between opposing level entries, `stairs`
for a change of at most one block per step, or `column` between vertically aligned
landings. Keep both landings clear.

A contact records 1 to 100,000 distinct full-block cells sorted by owner ID, X, Y and Z.
Terrain uses signed world coordinates. A supporting structure uses its unturned grid
from its lowest corner. Removing the last supporting cell releases the placement.
Restoring a contact restores support. An unloaded cell is unknown.

#### Blend terrain sources

Place up to 1023 more terrain sources inside the domain terrain (1024 in all). At each sampled
X/Z column, at most 16 sources may contribute, including the domain. Each source with
positive horizontal influence counts once before altitude and depth bands apply.
Sources can share a tile or have overlapping bounds without sharing a column.

Give each additional source a world-space
centre with `at` and `frame = world`. By default the source fills its rectangle. Zones named with `on` use their source's footprint. Put all
`volume` operations on the world domain. They run in written order after blending.

```ashfox
ashfox 1
world pass {
  import "std/world/terrain/landscapes" as land;
  seed = 7;
  block = 1m;
  eye_above = 64m;
  travel = (256m, 128m);
  projection_scale = 1273;
  terrain ground {
    preset = land.open_plain;
    size = (256m, 128m);
    river_widths = [1m, 20m, 40m];
    at = (0m, 0m, 0m); frame = world;
  }
  terrain spine {
    preset = land.open_plain;
    size = (128m, 128m);
    at = (32m, 0m, 0m); frame = world;
    priority = 1; weight = 2; transition = 16b;
    boundary = spline;
    boundary_x = [-52b, 0b, 52b, 36b, -32b];
    boundary_z = [-28b, -40b, 0b, 42b, 22b];
    climate = (0, 80); altitude = (-12b, 36b); depth = (0b, 48b);
    erosion = 0.25; terrace = 3b; phase = 1b;
    axis_x = [-56b, 0b, 48b]; axis_z = [-24b, 8b, 20b];
    width = [8b, 14b, 20b]; relief = [4b, 20b, 12b]; falloff = [1, 2, 3];
  }
  preview pass_view {
    camera = perspective; at = (0m, 34m, 45m); target = (0m, 12m, 0m);
    size = (1280, 720);
  }
}
```

The domain has weight 1. Each additional source contributes `weight` (0 to 16, default 1)
times two raised to `priority` (an integer from 0 to 16). Use zero weight to turn a source off.
The compiler normalizes full weights before fading their shares. A `transition` of 20 blocks
takes all 20 blocks to reach full strength, even at high priority. Seeded noise shifts the
smooth step within that width. The fade uses the shortest distance to the boundary. Climate limits fade inward too,
using 100 climate units per 96 blocks. Zero width keeps a sharp boundary.
Where fades overlap, each source covers a fraction of the sample from zero to its fade.
The compiler mixes the sources covering each fraction in proportion to their full weights.
The domain supplies the uncovered fraction. Surface families and their plants follow seeded
three-dimensional patches sampled at the surface. Soil and rock inherit the same family
unless an altitude or depth band changes the mix.
The strongest family wins after a bounded variation of its combined weight. This keeps
a weak contribution from scattering individual blocks across a dominant surface.
Exact ties follow the domain and then source name order.

`cover_patch_period` on the domain terrain sets the spacing of the noise lattice behind those
patches, from 1b to 1024b in whole blocks; without it the spacing is 9b. It is one value for
all families at all heights, and it is a spacing, not the diameter of a patch. The value counts
blocks, so 36b in a world of 1 m blocks keeps the nominal spacing of 9b in a world of 4 m
blocks. A `terrain_source` that serves as the domain can carry it.

- Use `boundary = polygon` for straight segments or `boundary = spline` for a closed
  Catmull–Rom curve. Give 3 to 256 paired local X and Z controls in blocks, clockwise
  with north at the top and positive Z south. Omit the repeated endpoint. Keep the
  entire curve inside `size`. The ring cannot cross or touch itself. A column joins
  the source when its centre lies inside. Set `runoff = dry` on a surface source to
  keep channels out of a protected depression.
- On the domain, `river_widths` gives the headwater, trunk and mouth widths. The defaults
  are `[1m, 8m, 40m]`. Use three nondecreasing values from 0.25 to 128 m. Width grows
  linearly with the square root of the upstream area between 64, 512 and 1024 m of
  catchment length, then stays at the mouth width. Channels occupy whole cells. Bends
  and joining channels can widen a measured cross-section. Channels curve within the
  space between drainage routes. Banks vary along the curve and open at the sea.
  These widths govern automatic reaches only.
- `water_policy = declared` on the domain keeps only the water that the sources ask for:
  the connected sea, water volumes, the water in a basin that retains it, your rivers and the
  lake that a river with `outlet = lake` runs into. No other stream or lake is carved, even
  in a depression of the same level. Leave the field out to keep automatic drainage.
- `profile = spine` has a pointed crest and quadratic flanks. Join axes on overlapping
  sources for spurs and use negative relief for valley cuts. For `profile = scarp`,
  `width` spans the toe to the crest. With positive relief and an eastbound axis the
  high side is south. Reverse the controls to swap sides. Omit `falloff` for both.
  On either profile, `gullies = [18m, 6m];` spaces the main channels about 18 m apart
  and cuts up to 6 m into the flank. Give two finite positive lengths in metres or
  omit the pair for an uncut slope. Seeded branches merge downhill. The cuts fade
  out at the crest, toe and shoreline.
- `climate` selects a range on a seeded noise field from 0 to 100. `altitude` measures
  absolute height and `depth` measures down from the source surface, both in whole blocks.
  All three ranges include the low end and exclude the high end. They must overlap at the sample.
- Give a terrain source 2 to 16 local `axis_x` and `axis_z` controls with matching lists of
  positive `width` radii and signed `relief`, all in blocks. The axis follows the controls.
  The default `profile = slope` takes one positive `falloff` exponent up to 16 per control.
  Negative relief cuts a valley. Positive relief raises a ridge.
- For steep walls, use `profile = canyon;` with negative relief at every control and omit
  `falloff`. For example, `axis_x = [0b, 0b]; axis_z = [-32b, 32b]; width = [12b, 12b]; relief = [-20b, -20b];`
  cuts a floor 20 blocks below the source surface before blending. The nominal radius is 12
  blocks. Spurs and clefts shift each rim by at most 45% of the radius or 8 m, whichever is
  smaller. The crest recedes below the plateau. Where the relief allows it, a 6–12 m cap can
  project over a recess one or two cells deep. Broken shelves and loose rock occupy part of
  the cut. Give the preset's `rock` surface several natural layers to show dipping beds.
  The layers do not set ledge heights. Use surface decorations or supported placements for
  plants and boulders.
- `erosion` (0 to 1, default 0) moves loose cover downhill to cardinal neighbours inside
  the source. Bedrock stays in place. Debris collects at the foot of a steep cut.
  All profiles accept terraces after erosion and before source blending.
  Positive `terrace` spacing and an optional `phase` from zero up to the spacing, exclusive,
  set horizontal ledges. Both accept half-block steps. The compiler blends density before
  choosing solid half-blocks. Each exposed span starts its own surface and soil layers.

#### Route a river

In a terrain or an exported `terrain_source`, name each river once across the world.
Give 2 to 16 pairs of local X and Z cells in downstream order. Each `levels` entry is
an absolute water elevation in metres, independent of the source datum and placement.
Levels may stay flat or fall. Between controls the surface follows distance along each
straight reach, rounded to half-block steps. Diagonal steps share a face.

Use a positive full `width` and minimum bed `depth` in metres. Width rounds to whole
cells, at least one. Depth rounds up to half blocks below the local surface. A
`water_depth` cover rule reads that depth. Banks grade into the surrounding ground.

The last cell must already hold sea or lake water at the final level for `outlet = sea`
or `outlet = lake`. For `outlet = river`, name the `receiver` and end on its wet
channel at the same level. Here the west branch meets the main river at 4 m.
Keep channels within the domain, clear of dry exclusions, crossings and cycles.

```ashfox
ashfox 1
world valley {
  import "std/world/terrain/landscapes" as land;
  seed = 7; block = 1m;
  eye_above = 180m; travel = (256m, 256m); projection_scale = 1200;
  terrain plain {
    preset = land.open_plain; size = (256m, 256m);
    river main {
      axis_x = [-17b, 9b, -13b, 22b, 11b];
      axis_z = [-83b, -37b, 5b, 51b, 97b];
      levels = [8m, 6m, 4m, 2m, 0m];
      width = 4m; depth = 1m; outlet = sea;
    }
    river west {
      axis_x = [-60b, -13b]; axis_z = [-12b, 5b];
      levels = [6m, 4m]; width = 3m; depth = 1m;
      outlet = river; receiver = main;
    }
  }
  terrain slope {
    preset = land.open_plain; size = (256m, 256m);
    at = (0m, 2m, 0m); frame = world; priority = 12;
    axis_x = [-17b, 9b, -13b, 22b, 11b];
    axis_z = [-83b, -37b, 5b, 51b, 97b];
    width = [32b, 35b, 41b, 48b, 54b];
    relief = [-3b, -5b, -7b, -9b, -12b];
    falloff = [1, 1, 1, 1, 1];
  }
  terrain coast {
    preset = land.open_plain; size = (256m, 30m);
    at = (0m, -12m, 113m); frame = world; priority = 16;
  }
  preview map { at = (0m, 156m, 100m); target = (0m, 4m, 0m); }
}
```

#### Changing the exposed ground

Use a `cover` inside a terrain to change its visible material after the compiler settles
the ground and water. For example, give the high ground inside a polygon the plain's
surface and use the same family's bed in shallow water.

```text
ashfox 1
world shelf {
  import "std/world/terrain/landscapes" as land;
  seed = 17; block = 1m; eye_above = 64m;
  travel = (256m, 256m); projection_scale = 1273;
  terrain ground {
    preset = land.green_coast; size = (256m, 256m);
    cover upland {
      preset = land.open_plain; elevation = (6.5m, 32m);
      boundary = polygon;
      boundary_x = [-96m, 64m, 48m, -80m];
      boundary_z = [-120m, -120m, -24m, 0m];
      fade = 2m; patch = 3b;
    }
    cover shallows { preset = land.open_plain; water_depth = (0m, 3m); }
  }
  preview ridge { at = (0m, 40m, 60m); target = (0m, 8m, 0m); }
}
```

- A dry rule needs `elevation`, a boundary, or both. Elevation measures the final top
  face in metres above the domain sea level. Dry land below sea level has negative elevation.
- Use `water_depth` instead of elevation for a bed. It measures positive depth from the
  local water surface, including lakes and flowing rivers. Zero depth never counts.
  Both ranges include the first value and exclude the second. Bounds may use millimetres
  written as fractional metres.
- A `polygon` or `spline` tests cell centres against clockwise X/Z controls in world metres.
  Supply `exclude_x` and `exclude_z` for a hole of the same kind. All supplied tests must
  pass. Repeat the rule with another name and outline for a disconnected patch.
- `fade` softens every edge inward, including both range limits, in metres. The world seed
  chooses whole patches (`patch` defaults to 4 blocks). Omit the fade for a sharp limit.
- The first winning rule in world declaration order applies. Each `terrain_source` contributes
  its rules in place, in written order. A missed patch falls through to later rules and
  finally to the original ground. Rules use world coordinates independently of the host's
  height footprint. Up to 256 rules share the terrain work budget without using any of the
  1024 source or 16 contributor slots.
- The chosen preset supplies the wet bed or the dry shore within the original shore width.
  Elsewhere its own `rock_slope` chooses rock or top, with exposed rock staying rock.
  Soil, deeper layers, plants, water and movement stay in place.

#### Terrain sources from modules

Each file holds 20,000 UTF-16 code units. A module can hold terrains for the world with
`export terrain_source`. Its body is that of a `terrain` block, with the `river`, `cover`, `volume` and `district`
blocks, but without `priority`. A world row takes one with `source`.

`assets/module/shapes.ashfox` names two terrains:

```text
ashfox 1
module shapes {
  import "std/world/terrain/landscapes" as land;

  export terrain_source base {
    preset = land.open_plain;
    size = (256m, 128m);
    at = (0m, 0m, 0m); frame = world;
    volume ledge { op = union; low = (10b, 17.5b, -4b); high = (19b, 20b, 4b); }
  }
  export terrain_source ridge {
    preset = land.open_plain;
    size = (128m, 128m);
    at = (32m, 0m, 0m); frame = world;
    profile = scarp;
    axis_x = [-56b, 0b, 48b]; axis_z = [-24b, 8b, 20b];
    width = [8b, 14b, 20b]; relief = [4b, 20b, 12b];
  }
}
```

The world names them:

```text
ashfox 1
world pass {
  import "../module/shapes.ashfox" as shapes;
  seed = 7;
  block = 1m;
  eye_above = 64m;
  travel = (256m, 128m);
  projection_scale = 1273;
  terrain ground { source = shapes.base; }
  terrain spine { source = shapes.ridge; priority = 1; }
  preview pass_view {
    camera = perspective; at = (0m, 34m, 45m); target = (0m, 12m, 0m);
    size = (1280, 720);
  }
}
```

The world row gives the name, the order and `priority`. Only the domain leaves `priority` out.
Write no other field or block beside `source`. A source cannot name another source, and one
source may serve several rows. A preset or district in the module resolves through the imports
of the module. Coordinates and lengths are read in the world, with its block size, as in a block
written there. The limit of 1024 terrains counts every row. Rows also share the 20,000 UTF-16
code units of the world file, which a long list of rows reaches first.

### district

The [waterfront example](https://github.com/sigee-min/ashfox/tree/main/docs/examples/districts) places a quay and a ridge.
The quay imports one woodland and plants it twice. Each file gets its own 20,000 UTF-16 code units.

In a module, write `export district copse { … }`. Put imports in the module that uses them.
Inside the district you can write `zone`, `path`, `plaza`, `place`, `at`, `populate`, `volume`
and other district instances. Write `on = terrain;` in each zone to bind the domain terrain.
Keep the seed, block size, terrain sources, view limits, look, audio and previews in the world.

Import the module with `import "./woodland.ashfox" as wood;`. Put each instance inside
the domain terrain or another district.

```text
district west { use = wood.copse; origin = (-38b, 0b, -10b); turn = 2; }
district east { use = wood.copse; origin = (38b, 0b, -10b); turn = 3; }
```

Give each instance a unique name. The origin uses whole blocks on X and Z and half blocks
on Y. You can also write it in metres. Turns 0, 1, 2 and 3 take south to south, east, north
and west. A nested origin is relative to its parent. A plaza with `frame = zone` turns
around the zone centre. Grid cells turn with their half-open bounds. At turn 1 a cell
at (0, 0) occupies (0, −1) relative to the origin. A deck in a matching cut stays seated
without moving its anchor by hand. Continuous prop positions turn as points.

Use local names inside the district. From outside, follow the instance names, as in
`west.hut` or `west.hut.entry` for a socket. The corresponding placement name in a flat
world is `west__hut`. Keep that name free. A district runs its volumes in place, including
nested volumes, before the next operation in its parent. Import order has no effect.
The world shares one work budget across all instances. Cycles and excessive expansion fail
before placement.

### zone

A part of the terrain that is built on.

- `on`: the terrain.
- `scale`: `small`, `medium` or `large`.
- `density`: a `curve` from a pack: how much of the frontage along the streets is built on, by distance
  along the streets from the civic plaza.
- `civic`: the plaza of the zone that the distance is measured from. A zone with a `plaza` block needs
  it; a zone without one measures from the middle of its main street.
- `loops`: the share of dead ends that join another street, from 0 to 1.
- `walk_width`, `walk_surface`: the walk to each door. A zone with a `place` block needs both.
- `size`, `at`, `frame`: leave them out to cover the whole terrain.

### path

A path is a street.

- `in`: the zone.
- `rank`: `access`, `local` or `central`. A `small` zone has no `central` path.
- `from`, `to`: a path or plaza of the zone. Without them the planner chooses the ends.
- `links`: paths or plazas that must connect. The street of a link takes this `surface`.
- `street`: a `street` class from a pack: widths, bends, climb, steps and ends.
- `surface`: a surface from a pack, for the travel way.
- `pier`: a surface from a pack. A path with it may cross water on a deck of that surface, on
  piers that reach the bed; a path without it stays on land.

### plaza

A square. It needs level dry ground.

- `in`: the zone.
- `size`: width and depth.
- `at`, `frame`: where it should be.
- `tolerance`: how far it may move from `at` to fit the ground. See [Tolerance](#tolerance).
- `links`: as for a path.
- `style`: a `square` from a pack: its field, rings and centre.

### place

Structures.

- `in`: the zone.
- `use`: one structure, or a list that takes turns.
- `count`: an exact number. The plan fails if they do not all fit.
- `front`: the path or plaza the doors face. These structures take their places on the path as you
  wrote it, from one end to the other, before the planner lengthens it. Only when that is full do
  they stand on an added stretch, and the build warns you how many do.
- `side`: `water` or `land`, with `front` = a path: which side of the path they stand on. The water
  side is the one nearer water; where neither is nearer, both count as the land side.
- `support`: `land`, `shore` or `water`. A `shore` structure stands partly over water.

For street lots, every outside door gets a walk to the street. A structure without one is only placed.
A door needs ground in front of it. Give the structure a floor or a step outside the door.
A structure on water gets no walk.

### populate

- `use` selects a crossed block, prop or actor.
- `along` a path or plaza, with `spacing` or `count`. A `count` is spread evenly over it.
- `in` a zone, with `count` or `density`.
- `support`: `land`, `shore` or `water`. Leave it out for a flying actor.
  See [Boats](#boats) and [Piers](#piers).

### preview

A named view for pictures. It does not change the world.

```text
  preview harbor_view { camera = perspective; at = (30m, 40m, 110m); target = (0m, 8m, 0m); stage = golden_hour; }
  preview map { camera = top; size = (1024, 1024); }
```

- `camera`: `perspective`, `top`, `front`, `back`, `left` or `right`.
- `at`, `target`: where the camera stands and where it looks.
- `stage` names a time key in the selected look.
- `weather`: `clear`, `rain`, `snowstorm` or `ashfall`. `rain` and `wetness` go from 0 to 1.
- `size`, `look`, `quality`, `background`: the picture.
- A `camera { fov = 56; }` block sets the lens.

A world needs a perspective preview with `at` and `target`, or a plaza that a street reaches; otherwise
the build refuses it with `world.no-start-view`.

## Packs

A pack is a module with one named export per definition.
A world writes a reference as `alias.name`.
Inside a pack, `alias.name` is from an import and a bare name is from the same pack: `top = lawn;`.

| Export           | What it is                                        | Used by                 |
| ---------------- | ------------------------------------------------- | ----------------------- |
| `terrain`        | ground height, sea, landforms and ground surfaces | `terrain.preset`        |
| `terrain_source` | one terrain of a world, without priority          | `terrain.source`        |
| `surface`        | a mix of blocks for paving or ground              | paths, streets, terrain |
| `curve`          | built frontage by distance from the centre        | `zone.density`          |
| `street`         | a class of streets: section, climb, steps, ends   | `path.street`           |
| `edge`           | what stands along a street or a square            | streets, squares        |
| `light`          | a road light and the policy that places it        | `street.lights`, `at`   |
| `square`         | the field, rings and centre of a square           | `plaza.style`, streets  |
| `structure`      | a voxel building                                  | `place.use`             |
| `prop`           | a still object: a lamp, a boat, a tree            | `populate.use`          |
| `actor`          | a moving thing: a person, an animal, a vehicle    | `populate.use`          |
| `look`           | sky, sun, fog, clouds and weather                 | `world.look`            |
| `audio`          | ambient sound rules                               | `world.audio`           |

A pack can pass on an export of another pack: `export <kind> <name> = alias.name;`.

The std packs are under `std/world/`.

| Pack                 | Exports                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `terrain/landscapes` | `green_coast`, `open_plain`, `meadow`, `earth`, `rock`, `beach`, `pebble_bed`                                                              |
| `surface/paths`      | `country_lane`, `paved_street`, `stone_quay`                                                                                               |
| `surface/terrain`    | ground textures such as `GrassTopSurface`, `DirtSurface`, `BeachSandSurface`                                                               |
| `prop/countryside`   | `bench`, `crate`, `barrel`, `sacks`, `boulder`, `oak`, `birch`, `fruit_tree`, `pine`, `spruce`                                             |
| `block/vegetation`   | `short_grass`, `medium_grass`, `tall_grass`, `wildflowers`, `flower_border`, `silver_grass`, `ferns`, `reeds`, `dry_grass`, `alpine_grass` |
| `actor/folk`         | `villager`, `sheep`, `seabirds`                                                                                                            |
| `audio/beds`         | `sea_coast`                                                                                                                                |

## World props and kits

A `structure` export is a building for `place`. Its doors become the entrances.
It states its deepest `plinth`, the `foundation` surface of a plinth above `0b`, and its `vines`.
The foundation faces the columns under the house and the higher ones that hold back its cut.
A `prop` can also be a named design of a structure file: `export prop maple = trees.maple_autumn;`.
A `prop` export names a `model` file or a `structure` file, and `populate` places it.

```text
  export prop lantern = "std/asset/prop/village_lantern";
  export prop raft = "../structures/raft.ashfox";
```

A file is placed as a whole. Give each piece of a kit its own file.
A structure file can reach below `y = 0`: see [Boats](#boats) and [Piers](#piers).

## Write your own pack

This pack has a ground, two surfaces, an animal, a sky and a sound.
It combines a std lantern with wildflowers. Save it as `assets/module/shore.ashfox`.

```ashfox
ashfox 1
module shore {
  import "std/world/surface/terrain" as natural;
  import "std/world/block/vegetation" as plants;
  import "std/asset/creature/sheep" as sheep_model;
  import "std/core/ambience/presets" as sounds;

  export prop lantern = "std/asset/prop/village_lantern";

  export surface lawn {
    layer grass { block = natural.GrassTopSurface; weight = 1; }
    decoration { use = plants.wildflowers; density = 0.03; }
  }
  export surface sand {
    patch = 1b;
    layer sand { block = natural.BeachSandSurface; weight = 6; edge = 1; }
    layer earth { block = natural.DirtSurface; weight = 1; edge = 5; }
  }
  export terrain cove {
    base = 6m; relief = 1m; sea = 4m;
    top = lawn; soil = sand; soil_depth = 1.5m; rock = sand; rock_slope = 1; shore = sand; shore_width = 3b; bed = sand;
    landform bay { kind = basin; at = (0m, 170m); radius = 180m; delta = 16m; }
    landform head { kind = ridge; at = (-58m, 30m); radius = 34m; delta = 8m; }
  }

  export design grazer : animal { model = sheep_model; dwell = 8; speed = 0.4; }

  export look sky {
    preset = sunlit_voxel; sun_elevation = 30deg; sun_azimuth = 215deg;
    clouds { altitude = 150; coverage = 0.3; }
  }
  export audio tide {
    rule wash { preset = sounds.OceanSurf; near_water = 24m; }
  }
}
```

A world imports it by its file: `import "../module/shore.ashfox" as shore;`.
Then `terrain ground { preset = shore.cove; size = (256m, 256m); }` uses its terrain.

### terrain

- `base` is the ground height and `relief` adds rolling ground. Seawater reaches ground below `sea`
  through cells that share an edge with one another and connect to the open sea.
- A `basin` landform lowers the ground. A `ridge` raises it.
  `retain_water = false` lets a basin drain.
- `top` is the ground. `soil` lies under it, down to `soil_depth`, and `rock` lies under that.
  If you omit `rock`, deeper blocks and exposed undersides use `soil`. If you omit `soil`, it uses `top`.
- `shore` is the ground within `shore_width` of water. `bed` is the ground under water.
- Dry ground as steep as `rock_slope` is `rock`. `1` is 45 degrees.

### surface

A surface mixes its layers in patches of `patch` blocks.
`weight` is the share of the layer. `edge` is its share in the shoulder of a street.

### street

A `street` states its travel way with `width`, or with a `profile` block that gives one `width` for
each rising `distance` along the street. State one of them. The way runs smoothly between two
distances and keeps the first and last width outside them. Each cell takes a whole number of
blocks. Distance is counted from the end of the street with the lesser `x`, then `z`.

A `band` block paves a strip of the way, flush with it. `offset` is the signed distance of its
middle from the centre line, positive towards `+z` where the street runs towards `+x`, and `width` is
how wide it is. A band has to fit on both sides of the centre line within the narrowest width; an
even width has one block less on one side. Junctions, crossings, bridges and stairs keep their own
surfaces. Lots keep the clearance of the widest part.

```text
export street market_lane {
  profile { distance = [0b, 24b, 48b]; width = [4b, 5b, 4b]; }
  band left { offset = -1b; width = 1b; surface = wear; }
  band right { offset = 1b; width = 1b; surface = wear; }
  ...
}
```

### light

A street's `lights` names one `light`. The planner stands its lamps over all zones at once: fixtures
that already stand come first, then junctions (a lamp in each of the four quarters, at a T too) and
entrances (dead ends, the mouths of squares and bridges, and where a street with `spacing` runs on as
one without or as another `light`), then the runs between them. A run longer than `spacing` is divided
evenly, sides in turn. Without `spacing` the street has lamps at junctions and entrances only.

A lamp takes the legal cell nearest the edge of the way, at most two cells off it, and level ground
before a plinth at the same distance.

```text
export light town = "std/asset/street/modern_streetlight" {
  spacing = 26b; separation = 6b; clear = 1b; rise = 1b; plinth = paving.kerb;
}
```

- `separation`: the least distance to any other road light.
- `clear`: free cells between the foot and walks and other things. The foot is never in a door or
  junction view.
- `rise`: how far the ground round the foot may differ. Where it differs at all, the lamp stands on
  a one-block plinth paved with `plinth`. Steeper ground, stairs and water refuse it.

A place with no legal spot that near stays without a lamp, and the build warns with
`light.omitted`. An `edge` takes no `light`. `square.center` and `at` may name one; it keeps its
distance from the planned lamps.

### actor

A `resident` or `animal` walks at `speed` metres per second. A ground animal needs
`dwell` in seconds for feeding. Set `daylight = true` to hide it at night.
Use `populate` to choose the site and count.

Set `flight_clearance` to a positive height in blocks or metres to fly above obstacles.
A `vehicle` always needs this height. Omit `dwell` and `daylight` for flyers.

### look and audio

A look starts from a `preset` and changes the sun, fog, clouds or weather.
A `look_preset` selects a local `world_timeline` by name with `timeline = Cycle;`. In the timeline, list 1 to 256 entries in `keys`. Give each a unique `id`, a `duration` in seconds and an `interpolation`, along with sun, sky, fog, tints, illuminance in lux, luminance in cd/m² and exposure in EV100. `anchor_stage` selects the initial key. `linear` blends toward the next key and `hold` keeps the current values. `emission` controls windows and lamps. `daylight` activates daytime actors.

Sound rules, layers and effects can list key IDs in `stages`. Each interval includes its start and excludes its end. Omit the list to allow all keys. A sound must also meet every stated `near_water`, `above`, `below` and `space` condition. Time wraps in either direction. Seeking samples only the destination and never replays skipped sounds. Moving backwards or more than 0.25 seconds ahead cancels active and pending ambience. Restarting clears the playback history. For a one-shot layer, the midpoint of the interval bounds sets the period in world seconds. The first eligible sample in each period triggers the sound.

## Your own buildings

A structure is one file. Save this house as `assets/structures/house.ashfox`.

```ashfox
ashfox 1
structure house {
  import "std/structure/block/solids" as solids;
  import "std/structure/block/shapes" as shapes;
  size = (7b, 6b, 7b);
  palette {
    wood = solids.block_oak_planks;
    tile = solids.block_bricks;
    stone = solids.block_cobblestone;
    door = shapes.block_oak_door(facing = south, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b; height = 4b;
    room hall { from = (1b, 1b); size = (5b, 4b); floor = stone; wall = wood; ceiling = wood; }
    facade hall.south {
      door { at = center; size = (1b, 2b); block = door; hinge = left; }
    }
  }
  box { from = (2b, 0b, 5b); to = (4b, 0b, 6b); block = stone; }
  box { from = (0b, 4b, 0b); to = (6b, 4b, 5b); block = tile; }
  box { from = (1b, 5b, 1b); to = (5b, 5b, 4b); block = tile; }
}
```

A pack exports it. This is `assets/module/kit.ashfox`.

```text
ashfox 1
module kit {
  export structure house = "../structures/house.ashfox" { plinth = 0b; vines = []; }
  export curve built { distance = [0b]; cover = [0.6]; between = step; }
}
```

To build six houses in `hamlet`, import the pack, give the zone its walks and add a `place` block.

```text
  import "../module/kit.ashfox" as kit;

  zone core { on = ground; scale = small; density = kit.built; loops = 0; walk_width = 2; walk_surface = paths.country_lane; }
  place homes { in = core; use = kit.house; count = 6; front = spine; }
```

## A shore with boats

This world has a quay, a pier, rafts and flowers. It needs four files.

`assets/worlds/landing.ashfox` is the world.

```text
ashfox 1
world landing {
  import "std/world/surface/paths" as paths;
  import "../module/boats.ashfox" as boats;
  seed = 7;
  block = 1m;
  eye_above = 16m;
  travel = (256m, 256m);
  projection_scale = 1273;

  terrain ground { preset = boats.coast; size = (256m, 256m); }
  zone town { on = ground; scale = medium; density = boats.built; loops = 0; civic = west; size = (80b, 48b); at = (4b, 14b); frame = terrain; }
  plaza west { in = town; size = (7b, 7b); at = (-18b, 22b); frame = terrain; tolerance = 8b; style = boats.landing; }
  plaza east { in = town; size = (7b, 7b); at = (26b, 22b); frame = terrain; tolerance = 8b; style = boats.landing; }
  path quay { in = town; rank = central; from = west; to = east; street = boats.quayside; surface = paths.stone_quay; }
  populate pier { along = quay; use = boats.pier; count = 1; support = shore; }
  populate rafts { along = quay; use = boats.raft; spacing = 9b; support = water; }

  preview map { camera = top; size = (1024, 1024); }
}
```

`assets/module/boats.ashfox` is its pack, with a terrain of its own.

```text
ashfox 1
module boats {
  import "std/world/surface/terrain" as natural;
  import "std/world/block/vegetation" as plants;

  export prop pier = "../structures/pier.ashfox";
  export prop raft = "../structures/raft.ashfox";

  export surface lawn {
    layer grass { block = natural.GrassTopSurface; weight = 1; }
    decoration { use = plants.wildflowers; density = 0.03; }
  }
  export surface sand {
    layer sand { block = natural.BeachSandSurface; weight = 1; }
  }
  export curve built { distance = [0b, 40b]; cover = [0.8, 0.4]; between = linear; }
  export square landing { field = sand; }
  export street quayside {
    width = 3b; bend = 5b; grade = 0.5; headroom = 3b; setback = (0b, 2b);
    shore_limit = 1b; shore_wish = 3b; turn_cost = 4b; span = 24b;
    junction = sand; crossing = sand; stair = sand;
    steps { flight = 8b; landing = (3b, 7b); bank = sand; }
    end { square = landing; size = (5b, 5b); }
  }
  export terrain coast {
    base = 6m; relief = 1m; sea = 4m;
    top = lawn; soil = sand; soil_depth = 1.5m; rock = sand; rock_slope = 1; shore = sand; shore_width = 3b; bed = sand;
    landform bay { kind = basin; at = (0m, 170m); radius = 180m; delta = 16m; }
    // Small basins along the shore: deep water right at the quay.
    landform berth_1 { kind = basin; at = (-12m, 27m); radius = 9m; delta = 3m; }
    landform berth_2 { kind = basin; at = (-4m, 27m); radius = 9m; delta = 3m; }
    landform berth_3 { kind = basin; at = (4m, 27m); radius = 9m; delta = 3m; }
    landform berth_4 { kind = basin; at = (12m, 27m); radius = 9m; delta = 3m; }
    landform berth_5 { kind = basin; at = (20m, 27m); radius = 9m; delta = 3m; }
  }
}
```

`assets/structures/raft.ashfox` floats. `assets/structures/pier.ashfox` is built out from the bank.

```ashfox
ashfox 1
// y = 0 is the water line: the lower layer is under water.
structure raft {
  import "std/structure/block/solids" as solids;
  size = (3b, 2b, 5b);
  origin_y = -1b;
  palette { log = solids.block_spruce_planks; deck = solids.block_oak_planks; cask = solids.block_barrel; }
  box { from = (0b, -1b, 0b); to = (2b, -1b, 4b); block = log; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 4b); block = deck; }
  set { at = (1b, 1b, 2b); block = cask; }
}
```

```ashfox
ashfox 1
// The landward end is at low z. The deck at y = 0 lies level with the bank.
structure pier {
  import "std/structure/block/solids" as solids;
  import "std/structure/block/trees" as trees;
  size = (3b, 2b, 12b);
  origin_y = -3b;
  palette { deck = solids.block_spruce_planks; pile = trees.block_dark_oak_log(axis = y); }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 11b); block = deck; }
  box { from = (0b, -3b, 6b); to = (0b, -1b, 6b); block = pile; }
  box { from = (2b, -3b, 6b); to = (2b, -1b, 6b); block = pile; }
  box { from = (0b, -3b, 11b); to = (0b, 1b, 11b); block = pile; }
  box { from = (2b, -3b, 11b); to = (2b, 1b, 11b); block = pile; }
}
```

You see a stone quay with a pier and three rafts beside it, and flowers on the grass.

### Tolerance

A plaza needs level dry ground. `at` says where you want its middle.
`tolerance` says how far the planner may move it: it takes the nearest site that fits.

- Without `tolerance` the plaza stands exactly at `at`, or the plan fails with `plaza_unfit`.
- If `tolerance` is too small, the message names the distance that is needed.

Move `plaza east` into the water with `at = (26b, 30b); tolerance = 3b;` and the plan fails:

```text
plaza_no_room (needs a tolerance of 8 blocks, has 3)
```

### Boats

```text
  populate rafts { along = quay; use = boats.raft; spacing = 9b; support = water; }
```

- y = 0 of the source is the water line. What lies below it is the draft.
  The water under the hull must be that deep.
- The whole hull, overhangs included, lies on water of one level with a free cell around it.
- All parts of the source must touch each other.
- `along` lays a boat beside the bank, one free cell off, near each `spacing` step.
  A step with no room is left out.
- `count` must be met, or the plan fails: `Only 4 of 9 "rafts" fit.`
- `in` a zone lays boats anywhere in it that fits, for boats at anchor.

If boats do not fit, the water is too shallow. Deepen it in the terrain, as the `berth` basins do.

### Piers

```text
  populate pier { along = quay; use = boats.pier; count = 1; support = shore; }
```

A prop on the shore that reaches a block or more below y = 0 is built out over the water.

- y = 0 is the water line. A deck there lies level with a bank one block above the water.
- The back of the source is its landward end. In a structure file the back is low z.
- At most half of its length lies over land.
- Boats keep a free cell from it.

A `place` block with `support = shore` is different: it puts a building partly over water,
and y = 0 of that structure is the ground of its lot.

### Decoration

```text
  export surface lawn {
    layer grass { block = natural.GrassTopSurface; weight = 1; }
    decoration { use = plants.wildflowers; density = 0.03; }
  }
```

A surface can carry a crossed block or a model prop that fits in one cell without a crown.
`density` sets the share of dry, free columns. The planner skips paving, houses and occupied cells.

Import `std/world/block/vegetation` as `plants` to use the same blocks in `at`, `populate`,
ground edge items and decorations. Each plant occupies the empty cell above a whole block.
It lets walkers and light through. Picking and removing it leaves the supporting surface intact.
`GrassTopSurface` is the ground itself.

To change the base pigments in a project module, import `std/world/block/plant` as `plant` and write
`export design sage : crossed_block { base = plant.vegetation; ramp = [#335141, #567a56, #95ae68, #c6d18b]; }`.
The module also exports `turf` and `tall`, a lower and a higher silhouette. These bases are tufts:
four cards lean apart and fill the block. A plant on the base `upright` keeps two crossed cards.
The world cell sets the pose, so it stays the same after edits, reloads and across tiles.
The base supplies a 128 × 128 texture. Replace `strokes` to change the silhouette.
Each stroke has a start and end in pixels measured from the upper left, a starting
`width`, an optional final `tip` diameter and a zero-based `ink` index into the ramp.
An optional `via` point bends the stroke towards it.

## Two worlds

### A market town

`fantasy_harbor` takes terrain, paths, small props and villagers from std,
and its buildings, boats and pier from a pack of its own.

```text
  plaza market { in = town; size = (15b, 11b); at = (22b, 12b); frame = terrain; tolerance = 6b; style = harbor.market; links = [quay]; }
  path quay { in = town; rank = central; from = west_end; to = east_end; street = harbor.quayside; surface = paths.stone_quay; }
  place hill_homes { in = town; use = [harbor.red, harbor.blue, harbor.terra]; count = 8; front = hill_street; }
  populate piers { along = quay; use = harbor.jetty; count = 1; support = shore; }
  zone wharf { on = ground; scale = small; density = harbor.quiet; loops = 0; size = (40b, 20b); at = (-4b, 66b); frame = terrain; }
  populate wharf_skiff { in = wharf; use = harbor.skiff; count = 3; support = water; }
```

### A salt works with its own pack

`beacon_cove` pumps brine from the cove and dries it in pans beside a road.
The world imports one pack of its own and nothing else: std is a set of packs, not a part of the language.

```text
  path pan_road { in = station; rank = local; from = yard; to = pan_end; surface = colony.track; }
  place pans { in = station; use = [colony.brine_pan, colony.salt_pan]; count = 3; front = pan_road; }
  place pump { in = station; use = colony.pump; count = 1; front = quay; support = shore; }
  populate moored { along = quay; use = colony.boat; spacing = 8b; support = water; }
```

## When a plan fails

Structures are never dropped. The message names the block that does not fit.

| Message                      | Try                                                             |
| ---------------------------- | --------------------------------------------------------------- |
| `plaza_unfit`                | Move the plaza to flat dry ground, or give it `tolerance`.      |
| `plaza_no_room`              | Raise `tolerance` to the number in the message, or move `at`.   |
| `no_non_overlapping_lot`     | Lower `count`, leave out `front`, or make the zone larger.      |
| `no_legal_route`             | Move the ends of the path: the way is too steep or under water. |
| `world.no-room`              | Lower the `count`, or make room. For boats, deepen the water.   |
| `world.unfit-hull`           | Join the parts of the boat, and let it reach the water line.    |
| `world.decoration-too-large` | Use a prop that fits into one cell.                             |
| `world.no-front-port`        | Give the structure a door with ground in front of it.           |
| `world.unreachable-door`     | Clear the walk from the door, or give it a step outside.        |
| `world.missing-coverage`     | State `eye_above`, `travel` and `projection_scale`.             |
| `world.coverage-too-small`   | Raise the value that the message names.                         |
