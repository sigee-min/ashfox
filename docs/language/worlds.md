# World syntax reference

Native world files use `ashfox 1` followed by `world <name> { ... }` under `assets/worlds/` and compile into deterministic chunked pure-voxel `ℤ³` GLB terrain, per-column `.height.bin` ground heights, `.nav.bin` walkability masks, a `world_horizon.glb` (one terrain draw, plus one water draw when the world has water), an optional `world_canopy.glb`, and a `<name>.world.json` manifest. Terrain and horizon meshes carry no vertex colour or baked lighting: albedo comes from the terrain atlas (biome tints are baked into atlas tile variants), so shadows, ambient occlusion and global illumination are left to the rendering engine. Water is exported as a `<lod>_water` child node with its own mesh under each terrain LOD node (so canonical `ashfoxTier` / `ashfoxLod` tiers swap terrain and water together) and under the horizon node, where it sits 0.125 below its level so it never shares a plane with chunk water: no vertex colour, `TEXCOORD_0` world-space UVs, `TANGENT`, and a `world_water` material with metallic 0, `extras.ashfoxWater` parameters, alpha blending and a ripple normal map, so engines shade depth themselves. Every chunk GLB references one shared power-of-two terrain atlas (`chunks/textures/terrain_base.png`, `terrain_mr.png`, `terrain_normal.png`, listed in the manifest's `textureFiles`) instead of embedding a copy; ship those files next to the chunks. Each block's atlas variant and orientation come from a hash of its integer world coordinates and the world seed, so they never depend on the chunk or on neighbouring blocks. At LOD0 every visible block face is its own quad on the integer `ℤ³` voxel grid showing one whole atlas tile: tops one per block, side walls one per block and per 1 m world layer (surface cap, then dirt, then stone with depth), so faces always meet at shared corners. LOD1 and LOD2 are 2 m and 4 m super-voxels of that same block grid: each cell takes the highest block under it, rounded up to its own height step, so a coarse level never dips below LOD0 and never shows terrain LOD0 does not have. Their surfaces sample the shared terrain atlas array using the tile layer carried by each face. A wall on a chunk border reaches down to the neighbouring chunk's LOD0 top, which is the lowest top any of its LODs can show, so neighbours at different LODs never open a gap; the outer edge of the world is closed by a wall four blocks deep. The horizon takes the lowest block under each of its cells, so it never rises above the streamed terrain. A chunk switches LOD by the camera's distance to the nearest point of its bounding sphere: the manifest's `lodDistances` (`[0, 40, 80]` for 1 m blocks, scaled with the block size) and the canonical `extras.ashfoxLod` metadata on each chunk root express the same rings.

For textured streaming, use an Ashfox SDK world loader. It binds the terrain sheets as texture arrays and samples the layer carried by each face, including across LOD swaps. A generic glTF viewer shows a neutral stone material for chunk terrain. Props, foliage and structure meshes that already carry packed UVs continue to display their texture charts in glTF viewers. Grass terrain uses a blade-textured cap and a separate soil transition on exposed sides.

## Root contract

| Block / field               | Contract                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terrain { ... }`           | `size`, `chunk_size`, `streaming`, `sea_level`, `ocean_floor`, `seed`, `edge = landlocked \| ocean` (defaults to `landlocked` when any region uses `basin`/`alpine_valley`/`canyon`, else `ocean`), `erosion { hydraulic; thermal; }`, `hydrology { rivers; lakes; }`                                                           |
| `atmosphere { ... }`        | `preset = golden_hour \| clear_day \| overcast \| twilight`, `sun_elevation`, `sun_azimuth`, `fog_color`, `fog_density`, optional `clouds { altitude; coverage; }`, optional `valley_mist { altitude; density; }`                                                                                                               |
| `region <name> { ... }`     | `landform = continent \| island \| archipelago \| basin \| alpine_valley \| canyon \| caldera \| ridged_spire`, `at = (x, z)`, `radius`, `elevation`, `climate = tundra \| temperate \| arid \| tropical \| volcanic`, `blend`, optional `[0, 1]` knobs: `coastal_plain` (`0.45`), `coast_warp` (`0.30`), `ruggedness` (`0.50`) |
| `settlement <name> { ... }` | `at`, `radius`, `safe_zone`, `tier = hamlet \| village \| town \| walled_city \| metropolis`, `fortified = true \| false`, `palette = timber_stone \| masonry_slate \| stucco_tile \| concrete_glass \| modular_alloy`, `districts = [...]`, `infill = true \| false`, `vista_target`, `plan = plaza_ring \| crossroads \| main_street \| hillside \| grid \| citadel`, `center = well \| fountain \| hearth \| market_square \| none`, `dressing = low \| medium \| high` (overrideable via `AshfoxSettings.world.village`), `flatten { blend; elevation?; }`, `buildings { <import> [as <alias>] [{ at \| offset; facing; }]; ... }` |
| `road <name> { ... }`       | `from`, `through = [...]`, `to`, `width`, `max_slope`, `surface = cobble \| dirt \| stone \| gravel \| sand`                                                                                                                                                                                                                    |
| `route <name> { ... }`      | `kind = trade \| patrol \| ferry \| trail \| caravan`, `from`, `through`, `to`, `width`, `max_slope`, `surface`                                                                                                                                                                                                                 |
| `bridge <name> { ... }`     | `on = <road>`, `at = (x, z)`, `span`, `width?`, `style = arch \| timber`                                                                                                                                                                                                                                                        |
| `cave <name> { ... }`       | `profile = karst_cavern \| timbered_mine \| masonry_vault \| bored_tunnel`, `entrance = (x, [y,] z)`, `exit? = (x, [y,] z)`, `path = [...]`, `radius`, `height?`, `connect_roads = true \| false`, `water_level?`, `lighting = torch \| lantern \| crystal \| strip \| none`, nested `chamber <id> { at; size; skylight?; pillars = natural \| timber \| masonry \| concrete \| none; }`, nested `branch <id> { from; exit?; path?; radius?; height?; }` |
| `poi <name> { ... }`        | `asset`, `at = (x, [y,] z)`, `facing`, `scale`                                                                                                                                                                                                                                                                                  |
| `landmark <name> { ... }`   | `kind = spire_ruin \| citadel \| ancient_tree \| monolith \| lighthouse`, `at`, `elevation`, `visibility_from = [...]`                                                                                                                                                                                                          |
| `zone <name> { ... }`       | `kind`, `bounds = ((minX, minZ), (maxX, maxZ))`, `danger`, `patrol_routes = [[(x, z), ...], ...]`, `encounter { cooldown; max_active; entry <model> { weight; count; time; crowd?; } }`                                                                                                                                             |
| `scatter <name> { ... }`    | `asset`, `biome = any \| [<biome id>, ...]` (default `any`; exact ids, see below), `climate?`, `density`, `min_spacing`, `avoid = [settlements, roads, routes, water, cliffs]`, `scale`, `seed`, optional `cluster { radius; count; spacing; }` |

Scatter `biome` ids are closed and matched exactly: `ocean_floor`, `beach_sand`, `temperate_grass`, `temperate_forest`, `alpine_rock`, `snow_peak`, `tundra`, `desert_sand`, `savanna`, `tropical_rainforest`, `volcanic_basalt`, `riverbed`, or `any`. Any other name (for example `forest` or `grassland`) fails with `world.syntax` and lists the valid ids.

Build budgets are closed ranges checked at parse time with `world.syntax`: `terrain size` is `64u`..`2048u` (the horizon keeps at most 128 columns per axis), the heightfield is at most 1025 samples per axis (`size / chunk_size * chunk_quads + 1`), LOD0 terrain is at most 1024 columns per axis (a `chunk_size` of 64 or less meshes 1 m columns), and every authored height (`sea_level`, `ocean_floor`, region, world, settlement and landmark `elevation`) is within `[-512, 512]`.

World `import` statements name relative structure sources (`import "../structures/tavern.ashfox" as tavern;`) and are consumed by settlement `buildings { ... }`; a non-relative, unresolved, size-less or unused import, or a building entry naming no import, fails with `world.import`. A placement's footprint is the imported structure's declared `size` (width x depth, rotated by `facing`); it is never authored. Overlapping placements fail with `world.layout`. Declarative settlements compile through a genre-agnostic `Street Graph -> Blocks -> Parcels` urban/rural solver supporting tiers (`hamlet`..`metropolis`), multi-district zoning (`citadel_acropolis`, `civic_plaza`, `market_ward`, `artisan_residential`, `harbor_quay`, `rural_homestead`, `outskirts_farmland`), stepped masonry retaining walls and walkable `stepped_alley` stone staircases, continuous fortified curtain walls with bastion towers and road-straddling gatehouses, harbor quays/piers, voxel-baked structure lots with masonry plinths and greedy `Box` colliders, skyline pyramid massing, and entrance-to-road nav connectivity; every authored coordinate must lie inside the terrain square `[-size/2, size/2)` or the source fails with `world.bounds`. Zone `rollEncounter` helpers in every runtime SDK share one xorshift32 roll.

Settlement placement aligns each rotated footprint to the world voxel grid, so the shell and mounted interior share the same position for both odd and even dimensions. Chunk metadata carries every exact, greedily merged collider box for the placed architecture. The mounted structure's playable metadata keeps interior prop collision. Walk through an authored doorway to enter a village building. Portals can connect to dungeons and other separate spaces. The chunk performance audit enforces the GLB byte budget, and the chunk metadata reports the complete box array and its count.

### Settlement layout

`plan` chooses the street shape and `tier` chooses only how large and how dense it grows, so every plan works at every tier. Streets bend with the ground and meet at the plaza.

- **Radius.** `radius` is a hard limit for every building the compiler places, corners included. A requested building with no free site fails with `world.layout`, which names the building and what blocked it. Enlarge `radius`, drop a building, or author its `at`/`offset`. Positions you author are kept as written.
- **Requested buildings.** Inns, chapels, halls and similar landmarks take sites facing the plaza. Houses follow the streets. A lot is cut to fit each building and its yard.
- **Infill.** Remaining street fronts are filled from the structures the world imports. Only the [roles](structures.md#structure-role) `dwelling`, `row_house`, `farmhouse` and `shop` repeat; a landmark stands only where `buildings` lists it. Import several houses to get variety. `infill = false` keeps only the listed buildings.
- **Dressing.** Each role brings its own yard: a forge has coal and an anvil, an inn has barrels and a cart, a cottage has a garden, herb pots and a washing line. Inns, forges and shops hang a trade sign from their front wall, and a raised street door gets a stone step. The square holds different stalls, a notice board and an old tree. Farm plots grow drawn crops, orchard trees or pasture. `palette = timber_stone` fences its yards; the other palettes wall them.

A `poi` or `scatter` `asset` must be one the compiler can draw: a tree, rock or other scatter asset, a `village_*` prop, or one of `stall_cloth`, `stall_bakery`, `notice_board`, `sign_tavern`, `sign_forge`, `sign_shop`, `herb_pots`, `laundry_line`, `wheelbarrow`, `hitching_rail`, `wall_lantern`, `town_signpost`, `war_banner`, `alarm_bell`, `goblin_war_totem` and `market_stall`. These are voxel versions baked into the chunk, not the showcase models of the same name. An unknown asset is not drawn and fails the audit.

`ashfox check` runs these settlement gates along with the terrain and walkability gates:

| Gate | Passes when |
| --- | --- |
| `lot_occupancy` | At least 70% of buildable lots hold a building |
| `unique_landmarks` | No landmark was repeated as infill |
| `authored_radius` | Every compiler-placed building lies inside `radius` |
| `settlement_dressing` | One plaza centerpiece, no bare farm plots, and no prop kind requested six or more times with none placed |
| `drawn_prop_assets` | Every prop and POI asset has a drawn shape |

## Streaming outputs

Village buildings use walk-in interiors in the same world space as roads and terrain. The finest chunk LOD carries the placed building's facade trim, window frames, and translucent glass. Coarser chunk LODs preserve a simple window surface that reflects daylight and glows amber after dusk.

The Three.js world runtime uses compiled structure fixture positions and village lanterns. Hearths, pendant lights, and candles have different brightness and range. Interior fixtures stay lit through the day, while outdoor lanterns brighten at dusk and night. Authored POIs contribute night lighting when their asset represents a light fixture, such as a lantern, brazier, torch, fireplace, or watch beacon. `loadWorld(idOrUrl, { lighting: { maxLights: 8, shadowLights: 2 } })` configures the camera-proximity light pool. Changing the time stage updates window emission and environment reflections. Sun shafts follow the sun direction through compiled room openings and fade in overcast weather.

The `<name>.world.json` manifest is the contract runtimes stream from:

| Field | Contract |
| --- | --- |
| `heightBin` | Decode contract of every `chunks/c_<cx>_<cz>.height.bin`: `layout = "column_top_u16"`, `samplesPerAxis`, `spacing`, `decodeMin`, `decodeMax`. Each file holds `samplesPerAxis^2` little-endian u16 values, row-major with `z` outer, one per LOD0 voxel column at `chunkOrigin + (i + 0.5) * spacing`. A value `v` decodes to the rendered column top `decodeMin + v / 65535 * (decodeMax - decodeMin)`, river carving included, so ground snapping and physics stand on the visible voxel steps. Decode only with `heightBin.decodeMin`/`decodeMax`. The world and chunk `heightMin`/`heightMax` fields are elevation ranges, not decode ranges. |
| `horizonFile` | `world_horizon.glb`, one draw call, meshed one chunk footprint at a time so no horizon triangle crosses a chunk border. A runtime drops the horizon triangles inside every streamed-in chunk footprint, so the coarse horizon never draws under loaded chunk terrain. |
| `worldState.life.smoke` | One emitter for each chimney over a burning fire, or over an open campfire: `position` at the mouth, `radius`, `kind = forge \| hearth`, and `levels` from 0 to 1 for each time stage. A building without a compiled fire has none. |
| `worldState.life.soundZones` | What a forge, tavern, chapel, plaza, farmyard or whole settlement sounds like: `position`, full volume inside `innerRadius`, silence beyond `radius`, the acoustic `space`, and `layers` of a `cue`, `gain` and time-stage `levels`. A layer with `everyS` plays now and then; any other layer loops. The world names the cues, and the game supplies the sounds. |
| `worldState.life.residents`, `animals` | Closed walking `loops` for each time stage, starting at the resident's own door or inside the animal's own yard. Every step clears walls, fences and furniture. `stops[].at` indexes `points` and adds an `activity`, `facingDeg` and `dwellS`. A resident with no loop for a stage is indoors. |
| `worldState.life.flocks` | Birds circling above the tallest roof: `center`, `radius`, `count`, `stages`. |

The Three.js SDK animates smoke, birds, and resident and animal proxies when a world has life metadata. Call the world handle’s `update(dt, camera)` each frame and `dispose()` when unloading it. Weather wind uses the positive world X axis. The web preview animates life at the world’s default time stage.
| `chunks[].lodDistances` | The chunk's `[LOD0, LOD1, LOD2]` switch distances in metres, the same values the chunk GLB declares in its LOD metadata. Measure them from the camera to the chunk bounds (`boundsMin`/`boundsMax`), not to the chunk centre, so the chunk under the camera stays at LOD0 for any `chunk_size`. |


```ashfox
ashfox 1
world greenvale {
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -18;
    seed = 7;
    erosion { hydraulic = 0.5; thermal = 0.35; }
    hydrology { rivers = 3; lakes = true; }
  }
  region valley {
    landform = alpine_valley;
    at = (0, 0);
    radius = 110;
    elevation = 72;
    climate = temperate;
    blend = 24;
  }
  settlement town {
    at = (-32, 24);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 12; }
  }
  road king_road {
    from = town;
    through = [(-10, -10)];
    to = (42, -28);
    width = 5;
    max_slope = 0.28;
    surface = cobble;
  }
  bridge valley_arch {
    on = king_road;
    at = (14.6, 5.3);
    span = 14;
    width = 5;
    style = arch;
  }
  scatter pines {
    asset = pine_tree;
    biome = [temperate_forest, temperate_grass];
    density = 0.08;
    min_spacing = 8;
    avoid = [settlements, roads, water, cliffs];
  }
}
```
