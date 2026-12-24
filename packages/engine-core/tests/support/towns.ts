import { parseWorldSource } from '../../src/project/world';
import { VILLAGE_TREE_IMPORTS } from './world';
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
