import fs from 'node:fs';
import path from 'node:path';
import { readSnapshot } from '@ashfox/asset-build';
import { BEDROCK_ACTOR_SOURCE } from './actor';

const ROOT = path.resolve(__dirname, '../../../../..');
// Recovery rebuilds this structure eleven times. Keep the delivery formats and
// playable metadata independent of the showcase's materials and furnishings.
const CACHE_HALL = `ashfox 1
structure cache_hall {
  density = 1; size = (11b, 14b, 11b);
  outputs = [java_structure, glb];
  palette {
    stair = "minecraft:oak_stairs";
    slab = "minecraft:oak_slab[type=bottom]";
    shelf = "minecraft:bookshelf";
    chest = "minecraft:chest[facing=east]";
    base = "minecraft:stone_bricks";
    wall = "minecraft:bricks";
    boards = "minecraft:oak_planks";
    post = "minecraft:oak_log[axis=y]";
    pane = "minecraft:glass_pane";
    lamp = "minecraft:lantern[hanging=false]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor ground {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (7b, 7b); kind = forge;
      plinth = base; wall = wall; floor = boards; ceiling = boards; frame = post;
    }
    facade hall.south {
      door {
        at = center; width = 1b; height = 2b; block = door; hinge = left;
        frame = post; lintel = post;
      }
    }
    facade daylight {
      on = [hall.west, hall.east, hall.north];
      window { at = center; width = 3b; height = 2b; y_offset = 1b; glass = pane; sill = base; lintel = post; }
    }
  }
  roof {
    on = hall; style = gable; axis = x; pitch = standard; overhang = 1b;
    stair = stair; trim = stair; ridge = slab; gable = wall;
  }
  set { at = (3b, 1b, 4b); block = chest; }
  set { at = (3b, 1b, 5b); block = shelf; }
  set { at = (3b, 1b, 3b); block = lamp; }
  set { at = (7b, 1b, 7b); block = lamp; }
}`;

const fixtureSource = (group: string, name: string): string => {
  if (name === 'bedrock_actor') {
    return BEDROCK_ACTOR_SOURCE.replace(
      'model bedrock_actor {',
      'model bedrock_actor {\n  import "shared/tints" as local;',
    ).replace('#141820', 'local.CacheTint.tint');
  }
  if (name === 'cache_hall') return CACHE_HALL;
  if (name === 'mist_sky')
    return `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 32u; seed = 5; }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`;
  return fs.readFileSync(path.join(ROOT, 'docs/showcase/assets', group, `${name}.ashfox`), 'utf8');
};

const writeSources = (directory: string) => {
  const groups = [
    { name: 'models', names: ['tideline_heron', 'bedrock_actor', 'gliding_ray'], format: 'glb' },
    { name: 'sprites', names: ['seed_pouch', 'stitched_panel'], format: 'png' },
    { name: 'sounds', names: ['leaf_steps'], format: 'wav' },
    { name: 'structures', names: ['cache_hall'], format: 'glb' },
    { name: 'vfx', names: ['firefly_spiral'], format: 'glb' },
    { name: 'worlds', names: ['mist_sky'], format: 'glb' },
  ];
  for (const group of groups) {
    const dest = path.join(directory, 'assets', group.name);
    fs.mkdirSync(dest, { recursive: true });
    for (const name of group.names) {
      const source = fixtureSource(group.name, name);
      if (name === 'gliding_ray')
        fs.cpSync(
          path.join(ROOT, 'docs/showcase/assets/models/finishes/gliding_ray.ashfox'),
          path.join(dest, 'finishes/gliding_ray.ashfox'),
        );
      fs.writeFileSync(path.join(dest, `${name}.ashfox`), source);
    }
  }
  fs.mkdirSync(path.join(directory, 'assets/module/shared'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'assets/module/shared/tints.ashfox'),
    'ashfox 1\nmodule tints { export design CacheTint { tint: color = #755033; } }\n',
  );
  return groups;
};
export const fixture = (directory: string) => {
  const groups = writeSources(directory);
  const exports = groups.flatMap((group) =>
    group.names
      .filter((name) => name !== 'gliding_ray')
      .map((name) => ({
        name,
        entry: { packageName: group.name, entryName: name },
        format: group.format,
        directory: `dist/${name}`,
      })),
  );
  return writeConfiguration(directory, groups, exports);
};
const writeConfiguration = (
  directory: string,
  groups: ReturnType<typeof writeSources>,
  exports: readonly {
    name: string;
    entry: { packageName: string; entryName: string };
    format: string;
    directory: string;
  }[],
) => {
  const configuration = {
    format: 'ashfox-workspace',
    version: 1,
    name: 'cache_metadata',
    packages: [
      ...groups.map((group) => ({
        name: group.name,
        root: `assets/${group.name}`,
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: group.names.map((name) => ({ name, path: `${name}.ashfox` })),
          modules:
            group.name === 'models'
              ? [{ subpath: './finish', path: 'finishes/gliding_ray.ashfox' }]
              : [],
          dependencies: group.name === 'models' ? [{ name: 'shared' }] : [],
        },
      })),
      {
        name: 'shared',
        root: 'assets/module/shared',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: [{ subpath: './tints', path: 'tints.ashfox' }],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports,
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: true,
        audio: 'ogg',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: exports
          .filter((entry) => ['models', 'sprites', 'sounds'].includes(entry.entry.packageName))
          .map((entry) => ({
            id: entry.name,
            source: entry.name,
            path: `assets/${entry.name}`,
          })),
      },
    ],
  };
  const target = path.join(directory, '.ashfoxworkspace');
  fs.writeFileSync(target, JSON.stringify(configuration));
  return readSnapshot(target);
};
