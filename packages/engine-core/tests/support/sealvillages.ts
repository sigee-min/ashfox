import { shelter, VILLAGE_TREE_IMPORTS } from './world';

export const aliasFiles = {
  'structures/tavern.ashfox': shelter('tavern', 12, 14, 10, 'inn'),
  'structures/blacksmith.ashfox': shelter('blacksmith', 10, 12, 10, 'forge'),
  'structures/timber_house.ashfox': shelter('timber_house', 8, 12, 8, 'dwelling'),
  'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 8, 10, 8, 'dwelling'),
};
const BASE_IMPORTS = `
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/timber_house.ashfox" as timber_house;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
`;

export const wrapInfillWorld = (body: string, imports = BASE_IMPORTS.trimEnd()): string => `ashfox 1
world village_alias_probe {
${VILLAGE_TREE_IMPORTS}${imports}
  terrain { size = 192u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 92; elevation = 24; climate = temperate; blend = 8; ruggedness = 0.05; }
${body}
}`;

export const ALIAS_COLLISION_SRC = wrapInfillWorld(`
  settlement oakford {
    at = (0, 0);
    radius = 42;
    tier = town;
    plan = crossroads;
    center = well;
    flatten { elevation = 24; blend = 6; }
    buildings {
      use lot_1 : tavern { offset = (-24, 0, -14); facing = south; }
      use lot_3 : blacksmith { offset = (24, 0, -14); facing = south; }
      use vacant_1 : thatch_cottage { offset = (-24, 0, 14); facing = north; }
      timber_house as lot_2;
      thatch_cottage as lot_4;
    }
  }`);

export const villageFiles = {
  'structures/tavern.ashfox': shelter('tavern', 14, 16, 12),
  'structures/blacksmith.ashfox': shelter('blacksmith', 12, 14, 10),
  'structures/timber_house.ashfox': shelter('timber_house', 10, 14, 10),
  'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 10, 12, 9),
};

export const wrapWorld = (
  body: string,
  imports = BASE_IMPORTS,
  hydro = 'rivers = 0; lakes = false;',
  size = 192,
): string =>
  `ashfox 1
world village_probe {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
${VILLAGE_TREE_IMPORTS}
  ${imports}
  terrain { size = ${size}u; chunk_size = 64u; seed = 21; sea_level = 0; ocean_floor = -16; hydrology { ${hydro} } }
  region slope_hills { landform = continent; at = (0, 0); radius = 92; elevation = 48; climate = temperate; blend = 18; ruggedness = 0.55; }
${body}
}`;

export const SINGLE_IMPORT = 'import "../structures/tavern.ashfox" as tavern;';

export const VILLAGE_PLANS = [
  ['plaza_ring', 'well'],
  ['crossroads', 'fountain'],
  ['main_street', 'hearth'],
  ['hillside', 'market_square'],
] as const;

export const villagePlanSource = (plan: string, center: string, size = 192): string =>
  wrapWorld(
    `
  settlement oakford {
    at = (-26, 22);
    plan = ${plan};
    center = ${center};
    buildings {
      tavern as inn;
      blacksmith as forge;
      timber_house;
      timber_house;
      use west_cottage : thatch_cottage { facing = east; }
    }
  }
  settlement outpost {
    at = (44, -24);
    plan = plaza_ring;
    center = none;
    dressing = low;
    buildings { thatch_cottage as watch_hut; }
  }
  road trade_road { from = oakford; to = outpost; width = 5; max_slope = 0.35; surface = cobble; }
  scatter pines { asset = scots_pine; biome = any; density = 0.5; min_spacing = 5; avoid = [settlements, roads, water]; }
  `,
    undefined,
    undefined,
    size,
  );
