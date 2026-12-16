import path from 'node:path';
import { readFileSync } from 'node:fs';
import { testModelWorkspace } from './propbundle';
import { WORLD_VEHICLE_MODELS } from './propmodel';
import { isStreetAsset } from './district';

import { actorParts, actorSkeleton, KIT, pkg } from './hamlet';

const sedanModules = ['parked', 'sedan'];
export const streetModels = (ids: readonly string[]) => {
  const { sedan, ...vehicles } = WORLD_VEHICLE_MODELS;
  const models = testModelWorkspace(
    [...ids, ...Object.values(vehicles)].filter((id) => !isStreetAsset(id) && id !== sedan),
  );
  for (const name of sedanModules) {
    const file = name + '.ashfox';
    models.files.push({
      path: 'assets/models/' + file,
      source: readFileSync(path.join(__dirname, file), 'utf8'),
    });
  }
  models.entries.push({ name: sedan, path: 'assets/models/parked.ashfox' });
  return models;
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
 use body : suit.Body { r = kit.R; u = suit.skin; v = suit.glass; }
}`;

export const actorFiles = (people: readonly { name: string; path: string }[]) => [
  ...people.map((p) => ({ path: 'assets/models/npc/' + p.path, source: actor(p.name) })),
  {
    path: 'assets/module/kit/motion.ashfox',
    source: KIT.replace(
      /}\s*$/,
      actorSkeleton.replace('skeleton S : kit.R', 'export skeleton S : R') + '}',
    ),
  },
  { path: 'assets/module/kit/costume.ashfox', source: costume },
];
export const streetConfig = (
  name: string,
  cfg: string,
  people: readonly { name: string; path: string }[],
  buildings: readonly { path: string }[],
) => {
  const config = JSON.parse(cfg);
  config.packages[0].manifest.dependencies.push({ name: 'kit' });
  config.packages[0].manifest.modules.push(
    ...sedanModules.map((id) => ({
      subpath: './' + id,
      path: id + '.ashfox',
    })),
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
    ...(buildings.length
      ? [
          pkg(
            'structures',
            'assets/structures',
            [],
            buildings.map((f) => ({
              subpath: './' + path.basename(f.path, '.ashfox'),
              path: f.path.slice('assets/structures/'.length),
            })),
          ),
        ]
      : []),
  );
  return config;
};
