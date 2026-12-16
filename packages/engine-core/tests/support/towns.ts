import { parseWorldSource } from '../../src/project/world';
import { shelter, compileTestWorld, VILLAGE_TREE_IMPORTS } from './world';
/** A stucco market town across a river from its outpost. */
export const TOWN_SRC = `ashfox 1
world medieval_town {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 43; hydrology { rivers = 1; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 116; elevation = 52; climate = temperate; blend = 24; }
  region north_spire { landform = ridged_spire; at = (0, -76); radius = 44; elevation = 92; climate = temperate; blend = 18; }
  settlement aldwick { at = (-36, 22); tier = town; plan = plaza_ring; palette = stucco_tile; buildings { tavern as market_inn; thatch_cottage as first_house; } }
  settlement south_post { at = (48, 34); radius = 14; }
  road market_road { from = aldwick; to = south_post; width = 5; max_slope = 0.25; surface = cobble; }
  bridge river_arch { on = market_road; at = (8, 28); span = 12; width = 5; style = arch; }
}`;

/** A fortified city on rugged, unflattened ground, with a hamlet by the river. */
export const WALLED_CITY_WORLD = `ashfox 1
world walled_city {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/stone_chapel.ashfox" as stone_chapel;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -20;
    edge = ocean;
    seed = 108;
    erosion { hydraulic = 0.5; thermal = 0.4; }
    hydrology { rivers = 2; lakes = true; }
  }
  region heartland {
    landform = continent;
    at = (0, 0);
    radius = 112;
    elevation = 62;
    climate = temperate;
    blend = 22;
    coastal_plain = 0.45;
    ruggedness = 0.65;
  }
  settlement high_citadel {
    at = (-36, 12);
    radius = 46;
    safe_zone = 52;
    tier = walled_city;
    fortified = true;
    palette = masonry_slate;
    plan = plaza_ring;
    center = fountain;
    dressing = high;
    vista_target = spire_beacon;
    districts = [citadel_acropolis, civic_plaza, market_ward, artisan_residential, outskirts_farmland];
    buildings {
      stone_chapel as abbey;
      tavern as crown_inn;
      thatch_cottage as ward_house;
    }
  }
  settlement river_hamlet {
    at = (48, -16);
    radius = 30;
    safe_zone = 34;
    tier = village;
    palette = timber_stone;
    plan = main_street;
    center = well;
    dressing = high;
    districts = [civic_plaza, rural_homestead, outskirts_farmland];
  }
  road royal_way {
    from = high_citadel;
    to = river_hamlet;
    width = 5;
    max_slope = 0.35;
    surface = cobble;
  }
  landmark spire_beacon {
    kind = citadel;
    at = (12, -48);
    elevation = 96;
    visibility_from = [(-36, 12)];
  }
}`;

export const townFiles = {
  'structures/tavern.ashfox': shelter('tavern', 8, 8, 8, 'inn'),
  'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 8, 8, 8, 'dwelling'),
};
export const cityFiles = {
  'structures/tavern.ashfox': shelter('tavern', 14, 16, 12, 'inn'),
  'structures/stone_chapel.ashfox': shelter('stone_chapel', 12, 16, 14, 'chapel'),
  'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 7, 11, 8, 'row_house'),
};
export const compileWalledCity = () =>
  compileTestWorld(parseWorldSource(WALLED_CITY_WORLD, 'walled_city.ashfox'), cityFiles);
