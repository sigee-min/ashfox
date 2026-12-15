import { NATURAL_PROP_IMPORTS, VILLAGE_TREE_IMPORTS } from './world';

export const RIVER_PROBE_WORLD = `ashfox 1
world river_probe {
  import "../structures/trees/english_oak.ashfox" as english_oak;
${NATURAL_PROP_IMPORTS}
  import "./shelter.ashfox" as shelter;
  import "./depot.ashfox" as depot;
  import "./outlook.ashfox" as outlook;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -20;
    seed = 77;
    erosion { hydraulic = 0.7; thermal = 0.45; }
    hydrology { rivers = 4; lakes = true; }
  }
  look {
    preset = golden_hour;
    sun_elevation = 12deg;
    sun_azimuth = 235deg;
    clouds { altitude = 92; coverage = 0.42; }
    valley_mist { altitude = 18; density = 0.35; }
  }
  region valley_basin {
    landform = basin;
    at = (0, 0);
    radius = 124;
    elevation = 64;
    climate = temperate;
    blend = 24;
  }
  region frost_spire {
    landform = ridged_spire;
    at = (8, -14);
    radius = 60;
    elevation = 116;
    climate = tundra;
    blend = 18;
  }
  settlement greenvale {
    at = (-56, 46);
    radius = 22;
    safe_zone = 26;
    flatten { blend = 14; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use north_shelter : shelter { offset = (-4, 0, -4); facing = south; }
      use hall : depot { offset = (8, 0, 6); facing = west; }
    }
  }
  settlement spire_outpost {
    at = (64, -44);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use gate_tower : outlook { offset = (0, 0, 0); facing = south; }
    }
  }
  road king_road {
    from = greenvale;
    through = [(-16, 30), (26, 8)];
    to = spire_outpost;
    width = 5;
    max_slope = 0.24;
    surface = cobble;
  }
  bridge west_arch {
    on = king_road;
    at = (-38, 38);
    span = 12;
    style = arch;
  }
  bridge east_arch { on = king_road; at = (46.9, -23.0); span = 20; width = 8; style = arch; }
  cave frost_grotto {
    entrance = (-18, 18);
    path = [(-6, 8), (4, 0)];
    radius = 4;
    profile = karst_cavern;
  }
  poi waystone_west {
    asset = town_signpost;
    at = (-32.5, 38);
    facing = east;
    scale = 1.2;
  }
  scatter oak_grove {
    asset = english_oak;
    biome = [temperate_forest, temperate_grass];
    density = 0.16;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
    cluster { radius = 14; count = 4; spacing = 5; }
  }
  scatter granite_rocks {
    asset = granite_boulder;
    biome = [tundra, alpine_rock];
    density = 0.08;
    min_spacing = 10;
    avoid = [settlements, roads, water];
  }
}`;

export const ARCHIPELAGO_WORLD = `ashfox 1
world shattered_realms {
  import "../structures/trees/savanna_cypress.ashfox" as savanna_cypress; import "../structures/trees/english_oak.ashfox" as english_oak;
  import "./harbor_inn.ashfox" as harbor_inn;
  import "./outpost.ashfox" as outpost;
  terrain {
    size = 512u; chunk_size = 128u; streaming = true; sea_level = 0; ocean_floor = -28; seed = 314;
    erosion { hydraulic = 0.55; thermal = 0.35; }
    hydrology { rivers = 5; lakes = true; }
  }
  look { preset = sunlit_voxel; }
  region sun_continent { landform = continent; at = (-125, -105); radius = 125; elevation = 88; climate = temperate; blend = 36; }
  region palm_atoll { landform = archipelago; at = (115, -90); radius = 110; elevation = 52; climate = tropical; blend = 30; }
  region ember_caldera { landform = caldera; at = (110, 118); radius = 95; elevation = 108; climate = volcanic; blend = 28; }
  region red_canyon { landform = canyon; at = (-115, 115); radius = 110; elevation = 78; climate = arid; blend = 32; }
  settlement port_haven {
    at = (-75, -62); radius = 22; safe_zone = 26; flatten { blend = 14; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { use harbor : harbor_inn { offset = (0, 0, 0); facing = east; } }
  }
  settlement mesa_camp {
    at = (-112, 84); radius = 18; safe_zone = 22; flatten { blend = 12; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings { use mesa_gate : outpost { offset = (0, 0, 0); facing = north; } }
  }
  road west_tradeway { from = port_haven; through = [(-98, 10)]; to = mesa_camp; width = 6; max_slope = 0.25; surface = cobble; }
  bridge west_bridge { on = west_tradeway; at = (-133.7, 2.8); span = 16; width = 6; style = timber; }
  route sea_ferry { kind = ferry; from = port_haven; to = palm_atoll; width = 8; }
  scatter tropical_palms { asset = savanna_cypress; biome = [tropical_rainforest, beach_sand, savanna]; density = 0.12; min_spacing = 10; avoid = [settlements, roads, water, cliffs]; }
  scatter temperate_oaks { asset = english_oak; biome = [temperate_forest, temperate_grass]; density = 0.14; min_spacing = 9; avoid = [settlements, roads, water, cliffs]; }
}`;

export const PLAYABLE_WORLD = `ashfox 1
world eldermere {
  import "./inn.ashfox" as inn;
  import "./tower.ashfox" as tower;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -18;
    seed = 55;
    erosion { hydraulic = 0.45; thermal = 0.35; }
    hydrology { rivers = 3; lakes = true; }
  }
  look {
    preset = golden_hour;
  }
  region central_basin {
    landform = basin;
    at = (0, 0);
    radius = 120;
    elevation = 76;
    climate = temperate;
    blend = 24;
  }
  settlement dawnwatch {
    at = (-48, 36);
    radius = 18;
    safe_zone = 22;
    flatten { blend = 12; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use watch_inn : inn { offset = (0, 0, 0); facing = east; }
    }
  }
  settlement north_keep {
    at = (46, -34);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use keep_tower : tower { offset = (0, 0, 0); facing = south; }
    }
  }
  road high_road {
    from = dawnwatch;
    through = [(-8, 12), (22, -10)];
    to = north_keep;
    width = 5;
    max_slope = 0.25;
    surface = cobble;
  }
  bridge river_arch {
    on = high_road;
    at = (-6.8, 11.5);
    span = 18;
    width = 6;
    style = arch;
  }
  cave deep_delve {
    entrance = (18, 28);
    path = [(24, 16), (30, 4)];
    radius = 3.5;
    profile = timbered_mine;
  }
  poi east_brazier {
    asset = village_hearth;
    at = (12, 24);
    facing = north;
  }
  landmark beacon_spire {
    kind = lighthouse;
    at = (-4, -42);
    elevation = 48;
    visibility_from = [(-48, 36), (46, -34)];
  }
  zone wolf_hollow {
    bounds = ((-14, 24), (24, 56));
    danger = 3;
    patrol_routes = [[(5, 34), (13, 34), (13, 40)]];
    encounter {
      cooldown = 45;
      max_active = 4;
      entry timber_wolf { weight = 3; count = (2, 4); time = night; crowd = 3; }
      entry stone_boar { weight = 2; count = 2; time = day; }
    }
  }
}`;

export const modernCitySource = (chunkSize: number) => `ashfox 1
world urban_phase2_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = ${4 * chunkSize}u; chunk_size = ${chunkSize}u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  settlement downtown {
    at = (-48, 4);
    radius = 64;
    tier = metropolis;
    plan = grid;
    palette = concrete_glass;
    fortified = false;
    dressing = high;
    buildings {
      timber_house as metro_hall;
      timber_house as arcade_a;
      timber_house as arcade_b;
      timber_house as office_c;
      timber_house as shop_d;
    }
  }
  settlement midtown {
    at = (68, 14);
    radius = 44;
    tier = town;
    plan = grid;
    palette = modular_alloy;
    fortified = false;
    dressing = medium;
    buildings {
      timber_house as annex_a;
      timber_house as annex_b;
    }
  }
  road central_ave { from = downtown; to = midtown; width = 8; max_slope = 0.18; surface = asphalt; }
}`;

export const VILLAGE_SRC = `ashfox 1
world perf_village {
${VILLAGE_TREE_IMPORTS}
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 128u; chunk_size = 64u; seed = 11; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region meadow { landform = continent; at = (0, 0); radius = 62; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.35; }
  settlement oakford {
    at = (0, 0);
    plan = crossroads;
    center = fountain;
    dressing = high;
    buildings {
      tavern as inn;
      timber_house;
      timber_house;
    }
  }
  scatter pines { asset = scots_pine; biome = any; density = 0.7; min_spacing = 5; avoid = [settlements, water]; }
}`;

export const PERF_VILLAGE_SIZES = {
  tavern: [14, 16, 12],
  timber_house: [10, 14, 10],
} as const;
