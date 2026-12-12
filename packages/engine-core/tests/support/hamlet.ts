import fs from 'node:fs';
import path from 'node:path';
import type { DirectoryFile, DirectoryWorkspace } from '../../src/project/directory/contract';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { VILLAGE_TREE_SPECIES } from './trees';
import { VILLAGE_TREE_IMPORTS } from './world';

const SHOWCASE_TREES = path.resolve(__dirname, '../../../../showcase/assets/structures/trees');

// A non-showcase world whose dwellings house villagers, rendered by the hamlet's own small
// `npc_villager` archetype model; the model takes its rig and clips from a workspace package.

const WORLD = (modelImport: string): string => `ashfox 1
world hamlet {
  import "../structures/cottage.ashfox" as cottage;
${VILLAGE_TREE_IMPORTS}
  import "../models/livestock/chicken.ashfox" as chicken;
  import "../models/livestock/flock_bird.ashfox" as flock_bird;
${modelImport}
  terrain { size = 128u; chunk_size = 64u; seed = 5; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 60; elevation = 48; climate = temperate; blend = 14; }
  settlement hamlet {
    at = (0, 0);
    radius = 24;
    safe_zone = 28;
    plan = main_street;
    center = well;
    dressing = low;
    buildings {
      cottage as east_home;
      cottage as west_home;
    }
  }
}
`;

const COTTAGE = `ashfox 1
structure cottage {
  size = (7b, 5b, 7b);
  role = dwelling;
  data_version = 3955;
  palette { plank = "minecraft:oak_planks"; }
  box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = plank; }
}
`;

const clip = (name: string, joint: string, swing: number): string => `
  export motion ${name} for R {
    duration = 0.4s; fps = 15; loop = loop; rest_relative = true;
    track ${joint}.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.2s = (${swing}deg, 0deg, 0deg) linear;
      key 0.4s = (0deg, 0deg, 0deg) linear;
    }
  }`;

const KIT = `ashfox 1
module motion {
  export rig contract R {
    joint root { parent = none; role = root; channels = (rotation, position); }
    joint head { parent = root; role = head; channels = rotation; }
    joint leg { parent = root; role = leg; channels = rotation; }
  }
${clip('idle', 'head', 6)}
${clip('walk', 'leg', 35)}
${clip('sit', 'leg', 80)}
${clip('work', 'root', 20)}
}
`;

/** One chart per part: a chart may only map cubes of one size. */
const PARTS = ['torso', 'belt', 'arm', 'head', 'nose', 'hat', 'limb', 'foot'] as const;

const chart = (name: string): string =>
  `chart ${name} box { fill = tone; roughness = 0.88; grain = soft; pattern gradient { to = deep; axis = y; space = local; soft = 0.6; } pattern ao { strength = 0.3; radius = 0.6u; } }`;

/** The hamlet's own archetype model: a small three-bone townsperson painted in `tone`. */
export const hamletVillager = (tone: string): string => `ashfox 1
model npc_villager {
  import "kit/motion" as kit;
  settings { density = 16; forward = north; profile = prop; crowd = true; crowd_fps = 15; }
  skeleton S implements kit.R {
    bind root { parent_origin = (0u, 8u, 0u); }
    bind head { parent_origin = (0u, 6u, 0u); }
    bind leg { parent_origin = (0u, 0u, 0u); }
  }
  surface contract C {
${PARTS.map((part) => `    chart ${part}_map box { coverage = opaque; }`).join('\n')}
    material = opaque;
  }
  surface skin: C {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #282c34; tone = (${tone}); deep = (#353c4a, #3b4252, #414a5a); }
${PARTS.map((part) => `      ${chart(`${part}_map`)}`).join('\n')}
    }
  }
  component Body {
    requires rig r: kit.R;
    requires surface u: C;
    bind bone b_root to r.root;
    bind bone b_head to r.head;
    bind bone b_leg to r.leg;
    geometry {
      bone b_root {
        cube torso { origin = (-2u, 8u, -2u); size = (4u, 6u, 4u); surface = u.torso_map; }
        cube belt { origin = (-2.5u, 8u, -2.5u); size = (5u, 1u, 5u); surface = u.belt_map; }
        cube arm_l { origin = (2u, 9u, -1u); size = (2u, 5u, 2u); pivot = (2u, 14u, 0u); rotation = (0deg, 0deg, 22.5deg); mirror_x = arm_r; surface = u.arm_map; }
        bone b_head {
          cube head { origin = (-1.5u, 14u, -1.5u); size = (3u, 3u, 3u); surface = u.head_map; }
          cube nose { origin = (-0.5u, 15u, -2.5u); size = (1u, 1u, 1u); surface = u.nose_map; }
          cube hat { origin = (-2u, 17u, -2u); size = (4u, 1u, 4u); surface = u.hat_map; }
        }
        bone b_leg {
          cube limb { origin = (-1u, 2u, -1u); size = (2u, 6u, 2u); surface = u.limb_map; }
          cube foot { origin = (-1u, 0u, -2u); size = (2u, 2u, 3u); surface = u.foot_map; }
        }
      }
    }
  }
  skeleton = S;
  motions = [kit.idle, kit.walk, kit.sit, kit.work];
  use Body as body { r = kit.R; u = skin; }
}
`;

const pkg = (
  name: string,
  root: string,
  entries: readonly { readonly name: string; readonly path: string }[],
  modules: readonly { readonly subpath: string; readonly path: string }[] = [],
  dependencies: readonly string[] = [],
) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package',
    version: 1,
    entries,
    modules,
    dependencies: dependencies.map((d) => ({ name: d })),
  },
});

export const HAMLET_WORLD_PATH = 'assets/worlds/hamlet.ashfox';
export const HAMLET_MODEL_PATH = 'assets/models/npc/npc_villager.ashfox';

/** Workspace configuration of the hamlet: its world, cottage, archetype model and motion kit. */
export const HAMLET_CONFIGURATION = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'hamlet',
  packages: [
    pkg('worlds', 'assets/worlds', [{ name: 'hamlet', path: 'hamlet.ashfox' }]),
    pkg('structures', 'assets/structures', [
      { name: 'cottage', path: 'cottage.ashfox' },
      ...VILLAGE_TREE_SPECIES.map((id) => ({ name: id, path: `trees/${id}.ashfox` })),
    ]),
    pkg(
      'models',
      'assets/models',
      [
        { name: 'chicken', path: 'livestock/chicken.ashfox' },
        { name: 'flock_bird', path: 'livestock/flock_bird.ashfox' },
        { name: 'npc_villager', path: 'npc/npc_villager.ashfox' },
      ],
      [],
      ['kit'],
    ),
    pkg('kit', 'assets/module/kit', [], [{ subpath: './motion', path: 'motion.ashfox' }]),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

export const HAMLET_WORKSPACE: DirectoryWorkspace = readDirectoryWorkspace(HAMLET_CONFIGURATION);

/** Hamlet sources; `importsVillager` false leaves its residents without an archetype model. */
export const hamletFiles = (importsVillager = true, tone = '#6a7689, #6f7c91, #748299') =>
  [
    {
      path: HAMLET_WORLD_PATH,
      source: WORLD(
        importsVillager ? '  import "../models/npc/npc_villager.ashfox" as npc_villager;' : '',
      ),
    },
    { path: 'assets/structures/cottage.ashfox', source: COTTAGE },
    {
      path: 'assets/models/livestock/chicken.ashfox',
      source: fs.readFileSync(
        path.join(SHOWCASE_TREES, '../../models/livestock/chicken.ashfox'),
        'utf8',
      ),
    },
    {
      path: 'assets/models/livestock/flock_bird.ashfox',
      source: fs.readFileSync(
        path.join(SHOWCASE_TREES, '../../models/livestock/flock_bird.ashfox'),
        'utf8',
      ),
    },
    { path: HAMLET_MODEL_PATH, source: hamletVillager(tone) },
    { path: 'assets/module/kit/motion.ashfox', source: KIT },
    ...VILLAGE_TREE_SPECIES.map((id) => ({
      path: `assets/structures/trees/${id}.ashfox`,
      source: fs.readFileSync(path.join(SHOWCASE_TREES, `${id}.ashfox`), 'utf8'),
    })),
  ] satisfies DirectoryFile[];
