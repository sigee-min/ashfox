export const THROUGH_WORLD = `ashfox 1
world sub_corridor {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain {
    size = 128u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -14; seed = 19;
    hydrology { rivers = 0; lakes = false; }
  }
  region central_ridge {
    landform = ridged_spire; at = (0, 0); radius = 58; elevation = 44; climate = temperate; blend = 14;
  }
  settlement west_town {
    at = (-42, 0); radius = 14; safe_zone = 18;
    flatten { falloff_radius = 10; elevation = 12; }
  }
  settlement east_town {
    at = (42, 0); radius = 14; safe_zone = 18;
    flatten { falloff_radius = 10; elevation = 12; }
  }
  cave ridge_tunnel {
    profile = masonry_vault;
    entrance = (-22, 12, 0);
    exit = (22, 12, 0);
    path = [(-10, 12, 0), (0, 12, 0), (10, 12, 0)];
    radius = 4;
    height = 5;
    connect_roads = true;
    lighting = lantern;
    chamber mid_vault {
      at = (0, 12, 0);
      size = (8, 7, 8);
      skylight = 3;
      pillars = masonry;
    }
    branch north_spur {
      from = (0, 12, 0);
      path = [(0, 12, -14)];
      radius = 3.2;
    }
  }
  road high_pass {
    from = west_town;
    to = east_town;
    width = 4.5;
    max_slope = 0.25;
    surface = cobble;
  }
  scatter portal_trees {
    asset = english_oak;
    biome = [temperate_forest, temperate_grass, alpine_rock];
    density = 0.35;
    min_spacing = 4;
    avoid = [settlements, water];
  }
}`;
