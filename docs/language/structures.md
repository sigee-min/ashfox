# Structure syntax

Structures describe parametric buildings and furnished interiors in `.ashfox` source.
One `structure` compiles a Minecraft Java Edition template (`.nbt`, placed via `/place template`),
a `1 block = 1.0m` GLB mesh whose `COLOR_0` carries only albedo tint, sky visibility and voxel AO (no baked light; the engine lights it from the compiled light descriptors) with instanced custom `.ashfox` props,
and a `.structure.json` (`PlayableStructureMeta`) runtime manifest for game engines and `game_assets` packs.

## Units and header

Use the shared `ashfox 1` header with an entry `structure` or a reusable `module`:

| Unit                 | Role                                       | Allowed declarations                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `structure id { … }` | Buildable building entry                   | `import`, `traits`, `density`, `seed`, `enclosure`, `size`, `origin_y`, `params`, `outputs`, `preview`, `palette`, `prefab`, `floor`, `staircase`, `roof`, `weathering`, `anchor`, `volume`, `zone`, `target`, voxel ops |
| `module id { … }`    | Shared prefab, schema & furnishing library | `import`, `palette`, `export schema`, `export prefab`, `prefab`                                                                                                                                                               |

- Declare [placement traits](model.md#placement-traits) once per structure when needed.
- `density = 1 | 2;`: procedural multi-tile texture resolution (`16px` at `1`, `32px` at `2`, defaults to `2`).
- `seed = 101;`: deterministic PRNG seed for `mix(...)` palettes, weathering, and surface grain.
- `size = (9b, 13b, 9b);`: positive integer dimensions up to `32767b` per axis, including the space below ground. The grid must fit unsigned 32-bit brick addresses. Compilation budgets account for expanded operations, cell work, resident memory and output bytes. Empty space needs no voxel pages.
- `outputs { java_structure data_version = 3955; }`: Minecraft Java DataVersion written to `.nbt` (defaults to `3955`, Minecraft 1.21). Declare it at most once per structure.
- `enclosure = enclosed;` is the default. It checks roof coverage, wall integrity and interior circulation. Use `enclosure = open;` for a roofless platform or crossing. Rooms and roofs are optional, but any room other than a courtyard still needs a weatherproof envelope. Trees and modules cannot declare enclosure.
- An open structure needs one grounded component and at least six supported walking cells with two blocks of clearance. Connect all walking levels and entrances (including `std.entry`) in one route from grade. Each step can rise at most half a block. Inspect `open_access` and `playable_circulation` in `check`, then see cell counts and floor levels in the exported `.structure.json` under `navigation`.
- For an open structure, mark each walking area, including the approach at grade, with a room on a named floor. For example, `floor upper { at = 1b; height = 3b; room deck { kind = courtyard; from = (3b, 0b); size = (6b, 3b); floor = wood; } }` lays an outdoor deck using the `wood` palette key. The room sets its footprint and `at` sets the support height. Use `staircase` to connect levels. Its treads, landings and approaches, ladders and entries join the supported room floors in the route. Every separated patch must be reachable. Canopies, rails and caps still block movement, but their tops need no access unless declared as floors. Without room footprints, every standable surface still counts, even with an entry anchor.
- `origin_y = -2;`: integer `-32767b..0b` grid floor below ground. Author `y = origin_y` maps to the grid floor, so buried roots and basements sit under `y = 0` (floors with a negative `y` lower it further).
- `params { w = 13; half = floor(w / 2); }`: typed scalar parameters and math helpers (`floor`, `ceil`, `round`, `min`, `max`, `abs`, `clamp`) usable in expressions and `(x, z)` / `(x, y, z)` coordinates.
- Coordinates `(x, y, z)` are `0`-indexed voxels where `+y` is up and `-z` is north (`forward = north`).

### Structure tags

Declare open tags and activities with `traits { tags = [workshop, forge]; activities = [smithing]; }`. A matching `structure_audit` record supplies the lot, yard and audit settings. Buildings without a matching rule appear only where requested.

### Tree structures

`traits { tags = [tree]; }` marks a tapered subvoxel tree structure. Living trees compile `limb` and `canopy` ops into one deterministic `TreeHierarchy` carrying continuous centerlines, positive radius taper, parent-child limb attachments (`root`, `trunk`, `bough`, `branch`, `twig`), and branch-attached crown lobes. Blocks are rasterized only inside the Minecraft `.nbt` exporter and never feed back into live rendering. Trees use the `tree` audit profile instead of the building profile: blank wall and gable, enclosure, interior, watertightness and facade checks never run. Its hard gates are `visible_geometry`, `tree_grounded` (bark reaching the authored ground plane `y = 0`, even when `origin_y` buries roots below it), `tree_trunk_mass`, `tree_canopy` (only an all-`deadwood_log` snag may be leafless), `tree_species_states` (only species bark logs, species leaves and `vine`) and `tree_connected` (limbs trace to grounded roots and every canopy lobe attaches to a connected branch). The `architecture` pillar scores positive taper, multi-order branching with sub-metre twigs, and stature; `craft` scores crown/twig attachment and tapered silhouette proportion.

Species bark logs are `oak_log`, `spruce_log`, `dark_oak_log`, `birch_log`, `palm_log`, `pine_log`, `willow_log`, `cherry_log` and `deadwood_log`. Cutout leaves are `<species>_leaves` for every leaf species (`oak`, `birch`, `conifer`, `palm`, `shrub`, `berry`, `willow`, `sakura`, `maple_autumn`, `spruce_snow`, `larch_gold`, `linden_urban`, `cypress`, `acacia`, `moss_vine`, `ginkgo_gold`) plus `spruce_leaves`. Default Java `.nbt` output rasterizes the hierarchy and writes the closest vanilla block for Ashfox-only species (for example `willow_log` as `minecraft:mangrove_log`, `palm_leaves` as `minecraft:jungle_leaves`) while keeping authored non-tree blocks and carved/protected air intact.

Every own `export design` of a structure is a variant: its fields (including imported `alias.Design.field` values) override params of the same name, and derived params are recomputed in order. Workspace compilation exposes each design (for example `young` and `mature` growth stages) as its own deterministic structure product under `variants.<design>`.

Canonical tree species live under `std/asset/tree/<species>` (plus `std/asset/street/urban_street_tree`). Street trees (`urban_street_tree`) keep a clean upright stem inside a 1.4 m grate pit with height 6.2–7.5 m, crown spread 3–4 m and clearance of at least 2.4 m. Courtyard trees (`orchard_tree` and `blossom_maple`) stand 5–8 m tall with crown spread at most 6 m and clearance of at least 2.2 m. Forest species retain their larger envelopes and buttressed slope-conforming root flares. Trees whose designs switch bark, leaves or crown shape (`alpine_larch`, `blossom_maple`, `savanna_cypress`, `urban_street_tree`) wrap each form's operations in a `repeat` with a design-controlled `count` (`1` runs the selected form; `0` omits it cleanly).

```text
structure oak_sapling {
  import "std/structure/tree/anatomy" as anatomy;
  import "std/structure/tree/palette" as tree;
  traits { tags = [tree]; } origin_y = -2; density = 1; seed = 4127; size = (15b, 15b, 15b);
  params { trunk_h = 7; crown_r = 3.5; crown_y = trunk_h + 1; }
  export design young { trunk_h: int = 5; crown_r: float = 2.6; }
  palette { bark = oak_log; leaves = tree.Oak.leaves; }
  limb { from = (7b, -1.6b, 7b); to = (7b, trunk_h, 7b); radius = 0.52; end_radius = 0.16; block = bark; }
  limb { from = (7b, 4.5b, 7b); to = (9.8b, trunk_h + 0.6, 7.6b); mid = (8.5b, 5.8b, 7.3b); radius = 0.22; end_radius = 0.06; block = bark; }
  place anatomy.RootFlare { at = (7b, 0b, 7b); rotate = 0; }
  canopy { at = (7b, crown_y, 7b); radii = (crown_r, 2.8, crown_r); block = leaves; density = 85; hollow = 32; }
}
```

### World props

Use `traits { tags = [prop]; }` to author block grids for props placed in worlds. See [world props and kits](worlds.md#world-props-and-kits) for imports and placement.

## Palette, material mixes, and custom models

Declare block references, weighted `mix(...)` palettes, and custom `.ashfox` props inside `palette { … }`:

```text
palette {
  wall = mix(stone_bricks * 70%, mossy_stone_bricks * 20%, cracked_stone_bricks * 10%);
  door = spruce_door(facing = north, half = lower, hinge = left, open = false);
  lantern = asset(custom_lantern, lantern(hanging = false));
}
```

- Use a catalog key or an imported record. For example, after `import "std/structure/block/shapes" as shapes;`, write `shapes.block_oak_stairs(facing = east)`. Each form accepts specific named fields. Quoted block IDs produce a syntax error with a suggested replacement. The solver automatically resolves corner stairs (`inner_left|inner_right|outer_left|outer_right`) and connected fence/wall/pane sides (`north|east|south|west`), and emits `minecraft:jigsaw` block entities for `std.entry`, `std.road`, and `std.wall_join` `anchor` connectors in `.nbt`.
- Each property key may appear only once per block state, including in mix entries and asset fallbacks.
- `key = alias.Design.field;` takes a block state from an imported `export design` string field (for example `"std/structure/tree/palette"`).
- `mix(stone_bricks * 70%, cobblestone * 30%)` draws once per block using the structure seed. Weights can be ratios or percentages. To draw once per cube, put a positive whole block length first, as in `mix(3b, stone_bricks * 70%, cobblestone * 30%)`. The default is `1b`. Cubes start at multiples of the length on each structure axis, so `-3` through `-1` share a range and `0` starts the next one.
- `asset(alias, fallback)` places an imported `.ashfox` model (`model Name { … }`) as an instanced mesh in GLB and `render` previews while writing the specified Minecraft fallback state into `.nbt`.
- Block names must be in the closed structure block catalog. Any other name, including every `mix` option and `asset` fallback, fails with `structure.unknown-block` and a nearest-name suggestion; Ashfox never guesses a substitute block.

### Collision by palette key

Put one `collision` block per overridden key beside its `palette`. It applies to
every use, including each outcome of a `mix`. For an exception, declare another
key for the same material. Unknown, repeated or ambiguous targets are errors.

```text
palette { trim = stone_bricks; wall = stone_bricks; }
collision trim { mode = exclude; }
collision wall {
  mode = proxy;
  box { from = (0b, 0b, 0b); to = (1b, 0.5b, 1b); }
}
```

Omission preserves the default solids. `exclude` takes no boxes and keeps the cell
visible. `proxy` replaces the solids with one or more boxes. Measure in `b` from
the minimum cell corner or the mounted asset's placement origin before rotation.
Bounds are geometric. From `0b` to `1b` spans one block. Use finite coordinates
with positive length on all three axes. A mount override leaves the imported model
unchanged. Physics, sweeps, navigation and edits use the compiled shapes.

## Semantic layout and architectural ops

Inside `prefab Name { … }` (or `export prefab Name { … }` in a `module`) and at the top level of `structure`, compose buildings using `{ key = value; }` blocks:

A floor's jetty extends the exposed edges of its combined room footprint, including rooms added by transformed prefab placements.

| Operation                                                                                                                                                | Behavior                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `floor name { at = 0b; height = 4b; [jetty = 1b;] … }`                                                                                                    | Scope rooms and facades to one story (`height >= 3b`) with optional cantilevered `jetty` overhang (`0b..2b`)                                                                                                             |
| `room id { from = (x, z); size = (w, d); kind = …; floor = k; wall = k; … }`                                                                             | Declare semantic room (open identifier such as `living`, `tavern`, `bedroom`, or custom game role)                                                                                                                       |
| `facade <targets> { door { … } window { … } arch { … } bay_window { … } arcade { … } }`                                                                  | Place doors (with `porch { … }`), shuttered windows, `bay_window` alcoves, `arcade` colonnades, and arches                                                                                                               |
| `staircase { in_room = r; style = straight\|l_turn\|u_turn\|spiral; at = (x, z); … }`                                                                    | Generate stairs with protected `>= 2b` headroom and automatic upper-slab cuts                                                                                                                                            |
| `roof { on = r; style = gable\|hip\|pyramid\|spire\|flat_parapet\|cantilever\|armored_bulkhead; axis = x\|z; … }`                                        | Build pitched stair roofs, `spire` turrets, or deck roofs (`flat_parapet`, `cantilever`, `armored_bulkhead`) with dormers and chimneys                                                                                   |
| `interior { dna { … } architecture { … } … }`                                                                                                            | Author cross-genre 5-layer interior shells, sculpted volumes, props, ceiling lights (`pendant`/`chandelier`), drapery, tabletop stories, contact AO, and `sun_shaft` hints                                               |
| `weathering { ground_moss { … } corner_quoin { … } chimney_soot { … } rust_streak { … } wall_breach { … } shattered_glass { … } vine_overgrowth { … } }` | Apply deterministic ground moss, corner quoins, chimney soot, metal rust streaks, circulation-safe wall breaches with rubble, shattered glass, and exterior vine overgrowth                                              |
| `anchor id : std.entry\|std.road\|<schema> { room = r; wall = …; … }`                                                                                    | Record world-connection connectors and typed gameplay anchors in `.structure.json`, `.hooks.json`, glTF `anchor_*` Empty Nodes, and `.nbt` jigsaw/block entities                                                         |
| `zone id [: std.courtyard] { … }`                                                                                                                        | Record semantic circulation or courtyard enclosure regions                                                                                                                                                               |
| `for i in start..end { … }`                                                                                                                              | Deterministic compile-time loop unrolling (`<= 128` iterations, depth `<= 3`) with `${i}` interpolation and `(expr)b` integer math                                                                                       |
| `set`, `box`, `hollow`, `walls`, `frame`, `carve`, `repeat`, `mirror`, `place`                                                                           | Low-level voxel, repeat/mirror, and prefab placement ops                                                                                                                                                                 |
| `repeat { axis = y; count = n; [step = 1;] … }`                                                                                                          | Repeats its ops `count` times `step` blocks apart; `count` is a literal or param expression in `0..64`, and `0` emits nothing, so a 0/1 design flag gates a whole form without writing air                               |
| `limb { from = …; to = …; [mid = …;] radius = r0; [end_radius = r1;] block = k; }`                                                                       | Continuous tapered subvoxel trunk/bough/branch/twig/root segment (`radius`, `end_radius` positive in `(0, 12]`), curved through optional `mid`; endpoints stay inside grid bounds and attach cleanly to parent limbs |
| `canopy { at = …; radii = (rx, ry, rz); block = k; [density = 82;] [hollow = 0;] [droop = 0;] }`                                                     | Seeded branch-attached crown lobe (`radii` positive in `(0, 24]`): `density` % cluster density, `hollow` % interior openness, `droop` hanging curtain length (m); rasterized only on `.nbt` export                 |

Staircase `facing` takes one cardinal direction and defaults to `north`. The translated base must be inside the grid, with two clear blocks above the last step at the exit. Mirroring reverses the turn, width and rails. Facade offsets and center rounding use the local wall’s increasing X or Z axis before placement. A reflection swaps door hinges.

Roof fields `under_eave` and `battlement` and chimney field `cap` accept the boolean literals `true` and `false`.

In a door’s `porch`, `canopy = timber;` chooses the palette key for the course above the pillars. Omit `canopy` to reuse `floor`. Horizontal lintels, including arcade spans and bay hoods that reuse `sill`, align axis-bearing blocks along the wall (X on north and south, Z on east and west).

Door and window headers show only the exposed ledge between courses in standalone and world meshes. An arched header needs solid support and clear space in front of every block under its keystone. For an even span, both middle blocks must qualify.

Generated attic windows use the pane material and render layer declared by the trim profile. In a sci-fi room, an amber strip light also gives the gable pane an amber glow. Chimney trim hides the shaft ends beneath the cap in both standalone and world meshes.

## Interior architecture, props, and lighting

Each `interior` accepts at most one block of each kind: `dna`, `architecture`, `lighting`, and `sun_shaft`. Volumes, groups, props, drapery, and stories can repeat.

Prop IDs must be unique within a room, including IDs generated by groups. Independent rooms can reuse the same ID. A story's `on` value resolves to an exact prop ID before it matches a prop kind.

Nest `interior { … }` directly inside a `room` block to compose genre-coherent interiors in `1/16` sub-voxel space without stair/slab furniture hacks. A structure names a standard profile bare (`shoji_lattice`), or as `alias.name` through an import of the module that declares it (`shell.tatami`):

```ashfox
ashfox 1
structure tea_room {
  import "std/structure/style/shell" as shell;
  import "std/asset/furniture/tables" as tables;
  import "std/asset/furniture/lighting" as lights;

  size = (11b, 14b, 11b);
  palette {
    wall = stone_bricks; floor = oak_planks; glass = glass_pane; stairs = spruce_stairs; slab = spruce_slab;
    door = oak_door(facing = south, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (9b, 9b); kind = living;
      wall = wall; floor = floor; ceiling = wall;
      interior {
        dna { arch = japanese; mood = zen_daylight; }
        architecture { floor_pattern = shell.tatami; wainscot = shoji_lattice; molding = timber_cornice; ceiling = slatted; }
        place chabudai { asset = tables.LowTable; at = (5, 1, 6); facing = south; }
        place hall_lamp { asset = lights.Pendant; }
        drapery curtains { on = windows; color = "#243b55"; }
        lighting { contact_ao_strength = 0.35; }
      }
    }
    facade hall.east { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade hall.south { door { at = center; size = (1b, 2b); block = door; } }
    facade hall.west { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
  }
  roof { on = hall; style = gable; axis = x; pitch = standard; overhang = 1b; stair = stairs; ridge = slab; trim = slab; gable = wall; }
}
```

A profile of your own pack is always named `alias.name`. The standard library declares no partition profile, so a pack declares one in a module, here `atelier.ashfox` beside the structure. After `import "./atelier.ashfox" as atelier;`, the room above takes `partition screen { style = atelier.lattice_screen; on = north; at = 3; doorway_at = 4; doorway_width = 2; }`:

```ashfox
ashfox 1
module atelier {
  export design lattice_screen : interior_profile {
    layer = partition;
    parts = [
      {u_at = (0, 1); y = (0, 2); v = (0, 2); tile = timber;},
      {u_at = (0, 1); y = (-2, 0); y_at = (1, 1); v = (0, 2); tile = timber;},
      {u = (0, 2); y_at = (0, 1); v = (0, 2); tile = timber; every = (16, 0);},
      {u_at = (0, 1); y_at = (0, 1); v = (0.5, 1.5); tile = wall; tint = #f6eedc; layer = translucent;}
    ];
  }
}
```

- `dna { arch = …; [furn = …;] [mood = …;] [organic = 0..1;] }`: select the room style and lighting mood by name. The standard styles are `rustic`, `japanese`, `modern`, `scifi`, `gothic`, `desert`, `industrial` and `nordic`; the standard moods are `warm_hearth`, `zen_daylight`, `minimal_bright`, `cyber_neon`, `arcane_dusk` and `sunbaked_ochre`. An imported pack can add its own `structure_style` and mood records.
- `architecture`: override the five shell layers (`floor_pattern`, `baseboard`, `wainscot`, `molding`, `ceiling`). Each value names an `interior_profile` record of that layer (bare for a standard one, `alias.name` for one of an imported pack), or `none`. `partition { style = …; }`, `alcove { kind = …; }`, `mezzanine { railing = …; }` and the name of a `drapery` block name profiles the same way. A profile is a list of boxes in 1/16 block with a surface role each; a `baseboard`, `wainscot` or `molding` profile stays within 3/16 of the wall face.
- Volumes, groupings & anchors: `platform` / `sunken`, `mezzanine`, `open_truss`, `alcove`, `partition`, and `wall_line` support furniture (`table`, `low_table`, `counter`, `l_counter`, `chair`, `swivel_chair`, `stool`, `sofa`, `cushion`, `bed`, `nightstand`, `wardrobe`, `shelving`, `cabinet`, `display_case`, `fireplace`, `wall_shelf`, `terminal`, `console_terminal`, `holo_screen`, `barrel_rack`, `rug`) and multi-piece arrangements via the `group` field of `place`, hanging `drapery` (the standard profiles `curtains` and `banner`, or one of a pack), and tabletop `story` vignettes (`tavern_meal`, `scholar_study`, `modern_workspace`, `scifi_diagnostics`, `hearth_prep`, `alchemy_brew`).
- To dress a table, import `std/structure/arrangement/surfaces` as `sets` and `std/asset/furniture/decor` as `decor`. Use `group = sets.KitchenPrep;` inside a table placement to select a preparation item from imported assets. For a specific count, use `scatter cups { query = { all = [cup]; }; on = chabudai; count = 3; }`. Items share the measured top surface and rotate with their support. A missing support or insufficient space produces a diagnostic.
- Canonical clearance: the final sub-voxel geometry determines walkability, headroom, doorway and window obstructions, and seat/station access. A ceiling beam adjacent to a window is evaluated as overhead by the headroom check; a beam entering the window aperture still obstructs the opening. Wide seats and stations use the resolved furniture footprint to find a reachable access cell, tabletop stories use their supporting station's access, and stories with `on = floor` use the room floor. A mezzanine with `stair_at` requires a reachable stair foot and a usable upper landing or another entrance to the deck. The clearance receipt states the blocked opening, seat/station, and stair counts, measured headroom, and reachable cell count; vanilla NBT clearance remains separate evidence. The 2-block minimum remains a hard gate, while circulation quality scores the share of reachable cells with at least 3 blocks of headroom (`comfortable_headroom_ratio`).
- Real-grid occupancy: Circulation and prop placement use the final evaluated room shape, authored block solids, and floor support, including `set`, `box`, and `carve` edits. An explicitly positioned (`at`) prop that intersects a real solid or lacks its required support is a compile error naming the room, prop, and conflict cell. Anchor-based props search supported, free cells and report an unplaced-prop diagnostic when none fits. Rugs require floor support but leave walkable cells clear; wall and ceiling mounts require a mounting surface instead and obstruct circulation only at their body height.
- A surface can name a `surface_finish`, a `relief_pattern` and a `contact_profile` from its module or an imported pack. For example, declare `export design satin : surface_finish { roughness = 0.25; }` in a module imported as `kit`, then set `finish = kit.satin;` on the surface. A pattern can supply `depth = 0.013m;`. The surface’s own `roughness` and `relief_depth` take precedence, then the profile, then the texture. Contact names identify colliders and support rules. Set `boundary = solid;` for walls, `transmitting` for openings that join panes and hide shared faces, or `porous` for permeable canopies.
- To change sideways reach for one structure, put `support { wood = 32; stone = 9; }` directly in its body. The standard shell still allows 8 blocks for wood and 5 for stone in other structures. Use one block and set each `support_rule` contact at most once, from 0 through 32 blocks. Zero allows no sideways reach. Omitted contacts use the pack rule for that contact, then the pack default, then zero. Conflicting pack rules still fail even when the structure sets its own value.
- Load rules apply to a structure that declares rooms. Every block must reach the ground through the blocks below or beside it; a pack `support_rule` limits how far a material reaches sideways. The build stops at the operation that last changed the named cell, with one of these messages:
  - `structure.unsupported`: `Nothing carries <block> at (x,y,z)`
  - `structure.stair-blocked`: `Stair <id> is blocked at (x,y,z)`
  - `structure.wall-intrusion`: `A block juts into <room> at (x,y,z)`
  - `structure.blocked-exhaust`: `<prop> has no exhaust to the sky at (x,y,z)`, for an asset whose `asset_traits` set `exhaust = true`
  - `structure.invalid-profile`: `<layer>: expected <allowed>; got <name>`
- Semantic facing & interior gates: When `facing` is omitted or auto-resolved, the post-layout solver orients seats toward adjacent focal stations (`table`, `counter`, `terminal`, `fireplace`) and aligns wall-backed storage/hearths away from solid walls while preserving `>= 1b` entry/station clearance. Interior audit hard gates fail closed on `chair_facing_wall`, `backwards_wall_furniture`, `blocked_seat_entry`, `blocked_station_access`, and `unpaired_seat_misaligned`. `no_floating_blocks` checks the same sub-voxel geometry that the GLB exports: every prop, clutter, and story box needs a contact chain to a solid block of the floor or a wall, or to a hung or mounted fixture. Contact uses the real surfaces and the rotated footprint (`rotate`), so furniture authored above the floor, at floor height over a `sunken` pit, or against an open arch with nothing beneath it fails.
- Lighting, sun shafts, and stained glass: Ashfox bakes no light into vertex colors. Interior `COLOR_0` carries only albedo tint and view-independent contact ambient occlusion; `lighting { contact_ao_strength = 0..1; }` overrides the mood default (also accepted: `kind`, `along`, `color`). Light fixtures are exported as runtime light descriptors, so the target engine's lights, shadows and global illumination do the shading. `facade` `window`/`bay_window` entries accept `stained_glass_color = "#hex"` to render double-sided translucent glass panes. `sun_shaft` only marks which openings face the authored sun direction (used by the interior lighting audit); no god-ray geometry or light colour is baked into the GLB, so daylight comes from the engine's own sun. The BFS solver enforces `>= 2b` Minecraft `.nbt` (`data_version = 3955`) headroom, zero floating blocks, and unobstructed openings.

## Complete canonical example

```ashfox
ashfox 1
structure shrine_hut {
  import "std/structure/arrangement/groups" as groups;
  import "std/asset/furniture/single_bed" as bed;
  import "std/asset/furniture/nightstand" as bedside;
  import "std/asset/furniture/writing_desk" as writing;
  import "std/asset/furniture/oak_chair" as seat;
  import "std/asset/furniture/desk_lamp" as lamp;
  import "std/asset/furniture/pendant" as pendant;
  density = 2;
  seed = 77;
  size = (9b, 13b, 9b);

  outputs { java_structure data_version = 3955; glb; }

  preview exterior { sheet = exterior; }
  preview cutaway { sheet = cutaway; }
  preview interior { sheet = interior; }

  palette {
    cobble = mix(cobblestone * 70%, mossy_cobblestone * 30%);
    moss_cobble = mossy_cobblestone;
    plaster = mix(white_terracotta * 85%, calcite * 15%);
    stone_brick = stone_bricks;
    chimney_brick = bricks;
    plank = oak_planks;
    spruce = spruce_planks;
    timber = spruce_log(axis = y);
    beam = spruce_log(axis = x);
    stair = spruce_stairs;
    trim_stair = dark_oak_stairs;
    ridge = spruce_slab(type = bottom);
    porch_stair = cobblestone_stairs(facing = north, half = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
    glass = glass_pane;
    sill = spruce_slab(type = top);
    shutter = oak_trapdoor(facing = south, half = bottom, open = true);
    porch_lamp = lantern(hanging = false);
  }

  floor ground {
    at = 0b;
    height = 4b;
    room cell {
      from = (1b, 1b); size = (7b, 6b); kind = bedroom; plinth = cobble; floor = plank; wall = plaster; frame = timber; ceiling = spruce;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = plank; baseboard = trim; ceiling = beamed; }
        place bunk { asset = bed; group = groups.BedroomSuite; }
        place desk { asset = writing; group = groups.StudyNook; facing = west; }
        place cell_lamp { asset = pendant; }
      }
    }
    facade cell.south {
      door {
        at = center;
        size = (1b, 2b);
        block = door;
        hinge = left;
        frame = timber;
        lintel = beam;
        porch {
          depth = 1;
          floor = stone_brick;
          pillars = timber;
          lamps = porch_lamp;
          steps = porch_stair;
        }
      }
    }
    facade windows {
      on = [cell.east, cell.west, cell.north];
      window { at = center; size = (1b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }

  roof {
    on = cell;
    style = gable;
    axis = z;
    overhang = 1b;
    pitch = standard;
    stair = stair;
    trim = trim_stair;
    ridge = ridge;
    gable = plaster;
    under_eave = true;
    chimney { room = cell; corner = nw; offset = (0b, 0b); width = 1b; rise = 2b; block = chimney_brick; cap = true; }
  }

  weathering {
    ground_moss { height = 2b; target = cobble; into = moss_cobble; rate = 30%; }
    corner_quoin { target = plaster; corners = stone_brick; }
  }

  anchor main_door : std.entry { room = cell; wall = south; normal = south; pool = "village:streets"; target = "road_join"; }
}
```

## Check, preview sheets, and build

```sh
npx --no-install ashfox check docs/showcase/.ashfoxworkspace --json
npx --no-install ashfox render --view cutaway docs/showcase/assets/structures/tidal_observatory.ashfox --output observatory_cutaway.png
npx --no-install ashfox build docs/showcase/.ashfoxworkspace --json
```

Built-in `"std/structure/..."` architecture (`medieval`), tree (`tree/palette` species bark/leaf designs, `tree/anatomy` oak-bark `RootFlare`, `ButtressFlare`, `Bough` and `Twig` prefabs) and modular dungeon (`dungeon/corridor`, `dungeon/chamber`, `dungeon/trap_gate` with `TrapPlate` hook) modules are available via `ashfox library std list structure`. Standalone `ashfox build` honors declared `outputs = [...];` (or `outputs { ... }`) and defaults to producing `.nbt` (`java_structure`) plus `1 block = 1.0m` `.glb` and `.structure.json` (`PlayableStructureMeta` semantic zones, lights, sockets, and interactables) from the same `.ashfox` source. Read physical solids from the asset’s `colliders` in the [game manifest](../guides/game-assets.md) or standalone `.hooks.json`. GLB builds apply hidden-face and trim strip culling, sub-voxel atlas batching, GPU instancing (`EXT_mesh_gpu_instancing`) for repeated custom props, and 3-tier semantic LOD (`_LOD0`, `_LOD1` simplified envelope `<= 25%` tris, `<= 60%` for `traits { tags = [tree]; }` cutout crowns, where the leaf crown shell that both tiers share counts in full and the ratio judges the rest, `_LOD2` single-draw vertex-color horizon hull with `extras.ashfoxTier` and `extras.ashfoxLod`). Structures target `<= 18` draw calls / `<= 18,000` tris / `<= 350 KB` (`<= 28` draw calls / `<= 45,000` tris / `<= 1.1 MB` for `compound`). Structures must pass all applicable hard gates and score at least 75/100. Enclosed structures score architecture, facade, interior and craft. Open structures score supported walking area (40), access (40) and craft (20). Declare `preview exterior { sheet = exterior; }`, `preview cutaway { sheet = cutaway; }`, or `preview interior { sheet = interior; }` to inspect architectural elevations, per-floor horizontal cuts, and room-centered eye-level views. Unused palette keys, unused imports, or unused private prefabs are rejected at compile time.
