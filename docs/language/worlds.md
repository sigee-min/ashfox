# World syntax reference

Native world files use `ashfox 1` followed by `world <name> { ... }` under `assets/worlds/` and compile into deterministic chunked greedy-meshed voxel GLB terrain, per-column `.height.bin` ground heights, `.nav.bin` walkability masks, a `world_horizon.glb` (one terrain draw, plus one water draw when the world has water), an optional `world_canopy.glb`, and a `<name>.world.json` manifest. Water is exported as a `<lod>_water` child node with its own mesh under each terrain LOD node (so `MSFT_lod` swaps terrain and water together) and under the horizon node, where it sits 0.125 below its level so it never shares a plane with chunk water: no vertex colour, `TEXCOORD_0` world-space UVs, `TANGENT`, and a `world_water` material with metallic 0, `KHR_materials_ior` 1.33, alpha blending and a ripple normal map, so engines shade depth themselves.

## Root contract

| Block / field               | Contract                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terrain { ... }`           | `size`, `chunk_size`, `streaming`, `sea_level`, `ocean_floor`, `seed`, `edge = landlocked \| ocean` (defaults to `landlocked` when any region uses `basin`/`alpine_valley`/`canyon`, else `ocean`), `erosion { hydraulic; thermal; }`, `hydrology { rivers; lakes; }`                                                           |
| `atmosphere { ... }`        | `preset = golden_hour \| clear_day \| overcast \| twilight`, `sun_elevation`, `sun_azimuth`, `fog_color`, `fog_density`, optional `clouds { altitude; coverage; }`, optional `valley_mist { altitude; density; }`                                                                                                               |
| `region <name> { ... }`     | `landform = continent \| island \| archipelago \| basin \| alpine_valley \| canyon \| caldera \| ridged_spire`, `at = (x, z)`, `radius`, `elevation`, `climate = tundra \| temperate \| arid \| tropical \| volcanic`, `blend`, optional `[0, 1]` knobs: `coastal_plain` (`0.45`), `coast_warp` (`0.30`), `ruggedness` (`0.50`) |
| `settlement <name> { ... }` | `at`, `radius`, `safe_zone`, `flatten { blend; elevation?; }`, `place <imported structure> as <alias> { offset; facing; }`                                                                                                                                                                                                      |
| `road <name> { ... }`       | `from`, `through = [...]`, `to`, `width`, `max_slope`, `surface = cobble \| dirt \| stone \| gravel \| sand`                                                                                                                                                                                                                    |
| `route <name> { ... }`      | `kind = trade \| patrol \| ferry \| trail \| caravan`, `from`, `through`, `to`, `width`, `max_slope`, `surface`                                                                                                                                                                                                                 |
| `bridge <name> { ... }`     | `on = <road>`, `at = (x, z)`, `span`, `width?`, `style = arch \| timber`                                                                                                                                                                                                                                                        |
| `cave <name> { ... }`       | `entrance = (x, [y,] z)`, `path = [...]`, `radius`, `kind = cavern \| mine \| dungeon_gate`                                                                                                                                                                                                                                     |
| `poi <name> { ... }`        | `asset`, `at = (x, [y,] z)`, `facing`, `scale`                                                                                                                                                                                                                                                                                  |
| `landmark <name> { ... }`   | `kind = spire_ruin \| citadel \| ancient_tree \| monolith \| lighthouse`, `at`, `elevation`, `visibility_from = [...]`                                                                                                                                                                                                          |
| `zone <name> { ... }`       | `kind`, `bounds = ((minX, minZ), (maxX, maxZ))` or `at` + `radius`, `danger`, `patrol_routes`, `encounter { cooldown; max_active; entry <model> { weight; count; time; crowd?; } }`                                                                                                                                             |
| `scatter <name> { ... }`    | `asset`, `biome = any \| [<biome id>, ...]` (default `any`; exact ids, see below), `climate?`, `density`, `min_spacing`, `avoid = [settlements, roads, routes, water, cliffs]`, `scale`, `seed`, optional `cluster { radius; count; spacing; }` |

Scatter `biome` ids are closed and matched exactly: `ocean_floor`, `beach_sand`, `temperate_grass`, `temperate_forest`, `alpine_rock`, `snow_peak`, `tundra`, `desert_sand`, `savanna`, `tropical_rainforest`, `volcanic_basalt`, `riverbed`, or `any`. Any other name (for example `forest` or `grassland`) fails with `world.syntax` and lists the valid ids.

Build budgets are closed ranges checked at parse time with `world.syntax`: `terrain size` is `64u`..`2048u` (the horizon keeps at most 128 columns per axis), the heightfield is at most 1025 samples per axis (`size / chunk_size * chunk_quads + 1`), LOD0 terrain is at most 1024 columns per axis (a `chunk_size` of 64 or less meshes 1 m columns), and every authored height (`sea_level`, `ocean_floor`, region, world, settlement and landmark `elevation`) is within `[-512, 512]`.

World `import` statements name relative structure sources (`import "../structures/tavern.ashfox" as tavern;`) and are consumed only by settlement `place`; a non-relative, unresolved, size-less or unused import, or a `place` naming no import, fails with `world.import`. A placement's footprint is the imported structure's declared `size` (width x depth, rotated by `facing`); it is never authored. Overlapping placements fail with `world.layout`, roads enter a settlement at its pad edge and route around structure footprints, and every authored coordinate must lie inside the terrain square `[-size/2, size/2)` or the source fails with `world.bounds`. Zone `rollEncounter` helpers in every runtime SDK share one xorshift32 roll.

## Streaming outputs

The `<name>.world.json` manifest is the contract runtimes stream from:

| Field | Contract |
| --- | --- |
| `heightBin` | Decode contract of every `chunks/c_<cx>_<cz>.height.bin`: `layout = "column_top_u16"`, `samplesPerAxis`, `spacing`, `decodeMin`, `decodeMax`. Each file holds `samplesPerAxis^2` little-endian u16 values, row-major with `z` outer, one per LOD0 voxel column at `chunkOrigin + (i + 0.5) * spacing`. A value `v` decodes to the rendered column top `decodeMin + v / 65535 * (decodeMax - decodeMin)`, river carving included, so ground snapping and physics stand on the visible voxel steps. Decode only with `heightBin.decodeMin`/`decodeMax`. The world and chunk `heightMin`/`heightMax` fields are elevation ranges, not decode ranges. |
| `horizonFile` | `world_horizon.glb`, one draw call, meshed one chunk footprint at a time so no horizon triangle crosses a chunk border. A runtime drops the horizon triangles inside every streamed-in chunk footprint, so the coarse horizon never draws under loaded chunk terrain. |
| `chunks[].lodDistances` | The chunk's `[LOD0, LOD1, LOD2]` switch distances in metres, the same values the chunk GLB declares in its LOD metadata. Measure them from the camera to the chunk bounds (`boundsMin`/`boundsMax`), not to the chunk centre, so the chunk under the camera stays at LOD0 for any `chunk_size`. |


```ashfox
ashfox 1
world greenvale {
  import "../structures/tavern.ashfox" as tavern;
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
    place tavern as north_inn { offset = (0, 0, 0); facing = south; }
  }
  road king_road {
    from = town;
    to = (42, -28);
    width = 5;
    max_slope = 0.28;
    surface = cobble;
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
