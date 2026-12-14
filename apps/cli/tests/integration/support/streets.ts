import fs from 'node:fs';
import path from 'node:path';
import { WORLD_PROP_IDS } from '../../../../../packages/engine-core/src/project/world/propIds';
import {
  WORLD_FAUNA_CLIPS,
  WORLD_VEHICLE_MODELS,
} from '../../../../../packages/library/sdk/spec/lifeModels';
import {
  districtFiles,
  districtSource,
  transitSource,
} from '../../../../../packages/engine-core/tests/support/district';
import { skylineSource } from '../../../../../packages/engine-core/tests/support/highrise';
import {
  actorParts,
  actorSkeleton,
  KIT,
  pkg,
} from '../../../../../packages/engine-core/tests/support/hamlet';
import {
  naturalSource,
  treeSource,
} from '../../../../../packages/engine-core/tests/support/stamps';
import { VILLAGE_TREE_SPECIES } from '../../../../../packages/engine-core/tests/support/trees';
import { testModelWorkspace } from '../../../../../packages/engine-core/tests/support/propbundle';

export type Street = 'district' | 'transit';
const structures = (name: Street) => {
  const files =
    name === 'district'
      ? new Map(districtFiles)
      : new Map([
          [
            'structures/offices.ashfox',
            skylineSource('offices').replace('tags = [hall]', 'tags = [dwelling]'),
          ],
        ]);
  const boards = ['spruce', 'oak'];
  [...files].forEach(([id, source], i) =>
    files.set(
      id,
      source
        .replace('spruce_planks', boards[i % 2] + '_planks')
        .replace('spruce_stairs', boards[(i >> 1) % 2] + '_stairs')
        .replace('spruce_slab', boards[i >> 2] + '_slab'),
    ),
  );
  if (name === 'district')
    files.set('structures/nature/shrub_hedge.ashfox', naturalSource('shrub_hedge'));
  for (const id of VILLAGE_TREE_SPECIES)
    files.set('structures/trees/' + id + '.ashfox', treeSource(id));
  return [...files].map(([file, source]) => ({ path: 'assets/' + file, source }));
};

const costume = `ashfox 1
module costume {
  import "./motion.ashfox" as kit;
  ${actorParts('#15516e, #37a5b6, #a1f0df').replace(/^  (skeleton|surface|component) /gm, '  export $1 ')}
}`;
const actor = (name: string) => `ashfox 1
model ${name} {
 import "kit/motion" as kit;
 import "kit/costume" as suit;
 settings { density = 16; forward = north; profile = prop; crowd = true; crowd_fps = 15; }
 skeleton = kit.S;
 motions = [kit.idle, kit.walk, kit.sit, kit.work];
 use suit.Body as body { r = kit.R; u = suit.skin; v = suit.glass; }
}`;
const view = (id: string, stage: string, position: string, target: string, fov = 60) => `
 preview ${id} { camera = perspective; position = (${position}); target = (${target}); camera { fov = ${fov}; } stage = ${stage}; width = 960; height = 600; }`;
const rainView = (dry: string, weather: string) =>
  dry.replace(/preview (\w+)/, 'preview $1_rain').replace('}', '} ' + weather);
const rain = 'weather = rain; wetness = 0.9; rain = 0.7; quality = high;';
const room = view('lodge', 'night', '5.5,33.2,11', '5.5,33.2,18', 60).replace(
  '960; height = 600',
  '640; height = 400',
);
const views = (name: Street) =>
  name === 'district'
    ? 'look { preset = sunlit_voxel; fog_density = 0.009; }\n' +
      view('npc_closeup', 'noon', '13.95,32.3,-34.5', '10.5,31.86,-34.5', 26) +
      view('plaza_day', 'noon', '0,35,6', '-9,45,-18') +
      view('plaza_night', 'night', '0,35,6', '-9,45,-18') +
      view('paving', 'night', '-9,32.6,0', '-2,32,1') +
      rainView(view('paving', 'night', '-9,32.6,0', '-2,32,1'), rain) +
      room +
      rainView(room, 'weather = rain; wetness = 1; rain = 0.8; quality = high;')
    : `preview overview { camera = perspective; azimuth = 40; elevation = 30; zoom = 1; width = 512; height = 512; }` +
      view('npc_closeup', 'noon', '-5.45,19.1,3.25', '-6.5,18.86,6.5', 26) +
      view('day_avenue', 'noon', '0,28,21', '0,48,-12') +
      view('night_neon', 'night', '-3,23,3', '-4,34,-24') +
      rainView(
        view('day_avenue', 'noon', '0,28,21', '0,48,-12'),
        'weather = rain; wetness = 0.85; rain = 0.6; quality = balanced;',
      ) +
      view('asphalt', 'night', '-2,19.6,25', '1,19,-9') +
      rainView(view('asphalt', 'night', '-2,19.6,25', '1,19,-9'), rain) +
      view('back_alley', 'golden_hour', '-2,20,25', '1,20,-9');

const streetConfig = (
  name: Street,
  cfg: string,
  people: readonly { name: string; path: string }[],
  buildings: ReturnType<typeof structures>,
) => {
  const config = JSON.parse(cfg);
  config.packages[0].manifest.dependencies.push({ name: 'kit' });
  config.packages[0].manifest.modules.push(
    ...people.map((p) => ({ subpath: './' + p.name, path: 'npc/' + p.path })),
  );
  config.packages.push(
    pkg(
      'kit',
      'assets/module/kit',
      [],
      [
        { subpath: './costume', path: 'costume.ashfox' },
        { subpath: './motion', path: 'motion.ashfox' },
      ],
    ),
    pkg('worlds', 'assets/worlds', [{ name, path: name + '.ashfox' }]),
    pkg(
      'structures',
      'assets/structures',
      [],
      buildings.map((f) => ({
        subpath: './' + path.basename(f.path, '.ashfox'),
        path: f.path.slice('assets/structures/'.length),
      })),
    ),
  );
  return config;
};

export const writeStreet = (temp: string, name: Street, chunkSize?: 32 | 64) => {
  const root = path.join(temp, name);
  const actors =
    name === 'district'
      ? ['farmer', 'guard', 'merchant', 'smith', 'villager']
      : ['commuter_casual', 'commuter_coat', 'commuter_suit'];
  const people = actors.map((role) => ({ name: 'npc_' + role, path: 'npc_' + role + '.ashfox' }));
  const models = testModelWorkspace([
    ...WORLD_PROP_IDS,
    ...Object.keys(WORLD_FAUNA_CLIPS),
    ...Object.values(WORLD_VEHICLE_MODELS),
  ]);
  const buildings = structures(name);
  const world =
    name === 'district'
      ? districtSource(undefined, chunkSize)
      : transitSource(undefined, chunkSize);
  const imports = [
    ...people.map((p) => ({ name: p.name, path: 'assets/models/npc/' + p.path })),
    ...models.entries,
  ]
    .map((e) => 'import "../' + e.path.slice(7) + '" as ' + e.name + ';')
    .join('\n');
  const entry = 'assets/worlds/' + name + '.ashfox';
  const files = [
    ...buildings,
    ...models.files,
    ...people.map((p) => ({ path: 'assets/models/npc/' + p.path, source: actor(p.name) })),
    {
      path: 'assets/module/kit/motion.ashfox',
      source: KIT.replace(
        /}\s*$/,
        actorSkeleton.replace('skeleton S implements kit.R', 'export skeleton S implements R') +
          '}',
      ),
    },
    { path: 'assets/module/kit/costume.ashfox', source: costume },
    {
      path: entry,
      source: world.replace('{', '{\n' + imports + '\n').replace(/}$/, views(name) + '}'),
    },
  ];
  const config = streetConfig(name, models.cfg, people, buildings);
  for (const f of files) {
    const file = path.join(root, f.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, f.source);
  }
  fs.writeFileSync(path.join(root, '.ashfoxworkspace'), JSON.stringify(config));
  return path.join(root, entry);
};
