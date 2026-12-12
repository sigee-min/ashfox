import { withRealPack } from './sdkreal';

// A 3×3 grid centers the village in a chunk so its buildings clear the terrain seams.
const SDK_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;
  import "../structures/trees/blossom_maple.ashfox" as blossom_maple;
  import "../models/npc/npc_merchant.ashfox" as npc_merchant;
  import "../models/npc/npc_smith.ashfox" as npc_smith;
  import "../models/npc/npc_villager.ashfox" as npc_villager;
  import "../models/livestock/chicken.ashfox" as chicken;
  import "../models/livestock/cow.ashfox" as cow;
  import "../models/livestock/sheep.ashfox" as sheep;
  import "../models/livestock/flock_bird.ashfox" as flock_bird;
  outputs = [glb];
  terrain {
    size = 192u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -16; seed = 77;
    hydrology { rivers = 0; lakes = false; }
  }
  region meadow {
    landform = continent; at = (0, 0); radius = 60;
    elevation = 42; climate = temperate; blend = 8; ruggedness = 0;
  }
  look {
    preset = sunlit_voxel;
    valley_mist { altitude = 18; density = 0.28; }
  }
  settlement hamlet {
    at = (0, 0);
    radius = 34;
    flatten { blend = 8; }
    tier = village;
    plan = main_street;
    center = well;
    dressing = high;
    infill = false;
    buildings {
      tavern as inn;
      blacksmith as forge;
      thatch_cottage as cottage;
    }
  }
}
`;

export const withSdkWorld = (check: Parameters<typeof withRealPack>[1]) =>
  withRealPack(
    {
      sources: ['worlds/frostspire_basin'],
      sourceOverrides: { 'assets/worlds/frostspire_basin.ashfox': SDK_WORLD },
      assets: [
        {
          kind: 'world',
          id: 'world.frostspire_basin',
          source: 'frostspire_basin',
          path: 'worlds/frostspire',
        },
      ],
    },
    check,
  );
