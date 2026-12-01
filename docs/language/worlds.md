# World syntax reference

Native world files use `ashfox 1` followed by `world <name> { ... }` under `assets/worlds/` and compile into deterministic chunked greedy-meshed voxel GLB terrain, 16-bit normalized heightfields, a 1-draw-call `world_horizon.glb`, and a `<name>.world.json` manifest.

## Root contract

| Block / field | Contract |
| --- | --- |
| `terrain { ... }` | `size`, `chunk_size`, `streaming`, `sea_level`, `ocean_floor`, `seed`, `erosion { hydraulic; thermal; }`, `hydrology { rivers; lakes; }` |
| `atmosphere { ... }` | `preset = golden_hour \| clear_day \| overcast \| twilight`, `sun_elevation`, `sun_azimuth`, `fog_color`, `fog_density` |
| `region <name> { ... }` | `landform = continent \| island \| archipelago \| basin \| alpine_valley \| canyon \| caldera`, `at = (x, z)`, `radius`, `elevation`, `climate = tundra \| temperate \| arid \| tropical \| volcanic`, `blend` |
| `settlement <name> { ... }` | `at`, `radius`, `safe_zone`, `flatten { blend; }`, `place <structure> as <alias> { offset; facing; footprint; }` |
| `road <name> { ... }` | `from`, `through = [...]`, `to`, `width`, `max_slope`, `surface = cobble \| dirt \| stone \| gravel \| sand` |
| `route <name> { ... }` | `kind = trade \| patrol \| ferry \| trail \| caravan`, `from`, `through`, `to`, `width`, `max_slope`, `surface` |
| `scatter <name> { ... }` | `asset`, `biome`, `climate?`, `density`, `min_spacing`, `avoid = [settlements, roads, water, cliffs]`, `scale`, `seed` |

## Example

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
    place tavern as north_inn { offset = (0, 0, 0); facing = south; footprint = (8, 8); }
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
