# Hooks and Schemas

Ashfox assets share typed gameplay semantics across `model`, `structure`, `sprite`, and `sound` units using domain-neutral hooks: `schema`, `anchor`, `volume`, `cue`, `meta`, `zone`, and `target`.

## Design Rules

- **Modular schema definitions**: reusable `schema` blocks belong in `module` files (`assets/module/*.ashfox`) and are declared with `export schema`. Entry files (`model`, `structure`, `sprite`, `sound`) import module schemas and attach instances instead of defining inline schemas.
- **No implicit coupling**: schema types live in the language grammar (`ashfox 1`), separate from game-specific titles or asset names.
- **Built-in `std.*` schemas**: `std.entry`, `std.road`, `std.wall_join`, `std.courtyard`, `std.sit`, `std.door_hinge`, `std.hitbox`, and `std.sfx` are available without imports.

## Declaring Schemas in Modules

```ashfox
ashfox 1
module gameplay_rules {
  export schema Contact : volume {
    field scale : float = 1;
    capability hit_region { transform = bounds; target = bone; multiplier = scale; }
  }

  export schema Sconce : anchor {
    field lit : bool = true;
    field tint : string;
    field power : float;
    field reach : float;
    field source? : enum(lantern, torch, hearth, emissive_prop);
    field facets? : string;
    field mask? : string;
    capability ownership {
      transform = at; target = placement; initial = lit; color = tint;
      intensity = power; radius = reach; emission = source; emits = facets; exclude = mask;
    }
  }

  export schema Landing : anchor {
    field side? : enum(north, east, south, west);
    capability entry { transform = at; target = socket; wall = side; }
  }

  export schema Hatch : anchor {
    field leaf : string;
    field angle : deg;
    capability hinge { pivot = at; target = leaf; swing = angle; }
  }

  export schema Perch : anchor {
    field rest : profile(lean = { offset = (0b, 0.25b, 0b); rotation = (12deg, 0deg, 0deg); });
    capability seat { transform = at; target = placement; pose = rest; }
  }

  export schema LootSpawn : anchor {
    field tier : enum(common, rare, epic) = common;
    field chance : float(0..1) = 0.65;
    field table : string;
    field prefab? : asset;
    target { minecraft = "minecraft:chest[facing=${facing}]"; }
  }

  export schema StormShelter : volume {
    field shield_ratio : float(0..1) = 1.0;
  }

  export schema MeleeHitbox : cue {
    field arc_deg : deg(10..360) = 110deg;
    field damage : number = 20;
  }

  export schema AiHearing : meta {
    field radius : float(0..120);
  }
}
```

A motion capability binds the anchor’s 3D `at` position to the pivot. Set `leaf` to a unique rigid joint in the model’s states and `angle` to its maximum absolute displacement in degrees. For a slide, use `capability slide` and bind `travel` to a `b` field in blocks. The state table owns motion.

A hit region uses a volume’s `bone` and axis-aligned `from` and `to` bounds in model units. Its ID names the hit zone. Give it a positive multiplier. The exported box follows the joint pose.

A model declares its own volumes. A component can also declare them, and each `use` gets one copy on the bones of that use. `bone` names a geometry bone of the component: a bound bone follows its joint, and any other bone follows the component. The hit zone ID is `<use>/<volume>`. A module cannot declare a volume outside a component, room or floor.

```ashfox
ashfox 1
module armor {
  export resource Frame : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  surface Plate {
    material = opaque;
    texture atlas {
      background = bg; background_alpha = 255;
      palette { bg = #101010; iron = (#156979, #3CA4B1, #9ADBDA); }
      chart plate { layout = box; fill = iron; }
    }
  }
  export component Chest {
    requires rig sk : Frame;
    requires surface skin : Plate;
    bind bone body to sk.root;
    geometry {
      bone body { cube shell { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.plate; } }
    }
    volume core : std.hitbox { bone = body; from = (-2u, 2u, -4u); to = (2u, 6u, -1u); damage_mult = 2; }
  }
}
```

`use chest : body.Chest { ... }` in a model gives that model the hit zone `chest/core`.

An ownership anchor binds a light to its placement. Map the initial state, colour, intensity, radius and emission kind to the schema’s fields. The optional `facets` and `mask` strings list space-separated model part paths for emission and shadow exclusion. Give each emitter its own paths when several sources share a fitting.

An entry binds the anchor ID to a structure socket. Specify its position in blocks with `at`, or set `room` and the mapped wall field (here `side`) to use the wall centre. Navigation and cameras use the solved socket. When the cell contains a door, the entry shares its placement and aperture IDs.

On a 3D seat anchor, set `rest = lean;` to select the declared pose. Each profile gives the local offset in blocks and rotation in degrees relative to the anchor. The exported seat identifies the furniture placement and its anchor, so two instances can use the same profile independently.

### Supported Field Types

- Primitives: `string`, `bool`, `number`, `int`, `int(min..max)`, `float`, `float(min..max)`, `asset`
- Dimensioned numbers: `unit` / `u`, `block` / `b`, `pixel` / `px`, `deg` (`deg(min..max)`), `second` / `ms` (`second(0s..1s)`), `hz` / `khz`
- Unit conversion: `s`/`ms` and `hz`/`khz` literals are interchangeable. Assignments, defaults, and range bounds are converted to the field's declared unit before validation and output, so `250ms` in a `second` field compiles to `0.25`; plain numbers are already in the declared unit.
- Vectors: `vec2`, `vec3`
- Enumerations: `enum(value_a, value_b, ...)` (bare identifiers at use sites, not quoted strings)
- Optional fields: append `?` after the field name (e.g. `field prefab? : asset;`)

## Hook Declarations on Assets

- **`anchor <id> : <schema> { ... }`**: point marker in 3D (`u`, `b`) or 2D sprite coordinates (`px`), optionally parented with `bone = <id>;`, `room = <id>;`, or `floor = <id>;`, plus `at = (...);` and `facing = north|south|east|west|up|down;`. In a structure, `at` is a point of the anchor’s room, floor or prefab on the 1/16-block lattice: an integer is an exact point too, so the middle of the first cell is `0.5b` across. A rotated placement turns the point with its cells, and anything off the lattice is a compile error. An entry anchor and `std.road`, `std.wall_join` and `std.courtyard` are grid connectors instead: their `at` names one cell in whole numbers.
- **Vector units**: a vector carries one unit (plain components adopt it); mixing units is `hooks.mixed-unit`. Models take `u` or `b` (1b = 16u), structures and compounds take `b`, sprites take `px`; any other unit is `hooks.invalid-unit`.
- **`volume <id> : <schema> { ... }`**: spatial bounds via `from`/`to` or `from`/`size`, with optional `bone`/`room`/`floor` parenting and `enclosure = enclosed|semi_open|open;`.
- **`cue <id> : <schema> { ... }`**: timeline marker or span via `clip = <name>;` and `at = <time>` or `at = <from>..<to>`.
- **`meta <id> : <schema> { ... }`**: arbitrary typed metadata bound via `target = <asset|sound>;` or global parameters.
- **`zone <id> [: std.courtyard] { ... }`**: structure circulation/enclosure region with `enclosure = enclosed|semi_open|open;`.
- **`target <anchor_id> { minecraft = "<blockstate>"; }`**: overrides a schema's `target` template for a specific structure anchor during Minecraft `.nbt` lowering.

## Standalone Structure Hook Example

```ashfox
ashfox 1
structure shrine_outpost {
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
      from = (1b, 1b); size = (7b, 6b); kind = outpost; plinth = cobble; floor = plank; wall = plaster; frame = timber; ceiling = spruce;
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
        at = center; size = (1b, 2b); block = door; hinge = left; frame = timber; lintel = beam;
        porch { depth = 1; floor = stone_brick; pillars = timber; lamps = porch_lamp; steps = porch_stair; }
      }
    }
    facade windows {
      on = [cell.east, cell.west, cell.north];
      window { at = center; size = (1b, 2b); y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }

  roof {
    on = cell; style = gable; axis = z; overhang = 1b; pitch = standard;
    stair = stair; trim = trim_stair; ridge = ridge; gable = plaster; under_eave = true;
    chimney { room = cell; corner = nw; offset = (0b, 0b); width = 1b; rise = 2b; block = chimney_brick; cap = true; }
  }

  weathering {
    ground_moss { height = 2b; target = cobble; into = moss_cobble; rate = 30%; }
    corner_quoin { target = plaster; corners = stone_brick; }
  }

  anchor main_door : std.entry { room = cell; wall = south; normal = south; pool = "village:streets"; target = "road_join"; }
  zone courtyard_zone : std.courtyard {
    from = (1b, 0b, 7b);
    to = (7b, 3b, 8b);
    enclosure = semi_open;
    shape = rect;
    pool = "yard";
  }
}
```

## Outputs and Engine Bindings

- **Sidecar JSON**: builds emit `<target>.hooks.json` alongside asset outputs whenever an asset declares hooks.
- **Structure frame**: `.hooks.json`, glTF anchor nodes, `extras.ashfox.hooks` and `.structure.json` share one frame: X/Z centred on the footprint, Y from the ground (`.nbt` stays in grid cells). A socket anchor such as `std.entry` takes its point from the solved structure socket, so `room = cell; wall = south;` without `at` is the floor cell at the centre of the south wall.
- A custom anchor such as `desk` inherits each prefab placement’s position and rotation and gets an ID such as `Pair_2.Desk_1.desk`, while an anchor declared directly in the structure keeps its authored ID.
- **Rig frames**: rig `anchor` and `socket` frames are exported as joint-parented hook anchors (schemas `rig.anchor` and `rig.socket`, the socket contract in `props.contract`); `equip(socket, …)` mounts only on these and fails on an unknown socket. A hook anchor may not reuse a rig frame id (`hooks.duplicate-rig-frame`).
- **glTF**: 3D models and structures append `anchor_<id>` Empty Nodes (parented to the referenced bone node when `bone` is specified) with zero added draw calls, plus normalized hook payloads in `extras.ashfox.hooks`. Anchor and `hitzone_<id>` nodes carry the bone-local pose `inverse(boneWorld) * modelSpacePose`; these GLB nodes are the only placement authority for the runtime SDKs, and `.hooks.json` positions are model-space metadata, never a fallback ([engine contract](../guides/sdk.md#engine-contract)).
- **Typed codegen**: pass `--sdk three|bevy` (for example `ashfox build .ashfoxworkspace --sdk three,bevy`) to emit typed hook schemas alongside the runtime SDK under `<build>/sdk/` (Three.js in `ashfox-three.ts`, Bevy 0.20.1 in `bevy/src/hooks.rs`).
