import { dressingSource } from './fixtures';
import { ambientSpec, INDEX_SOURCE, INDEX_PATH } from './defaults';
import { worldLifeModels } from '../../../../packages/library/sdk/spec/lifeModels';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
  type AshfoxWorldLifeOptions,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { NPC_CLIP_ORDER, NPC_CLIP_ROWS, syntheticNpcKit } from './npckit';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';

import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_AMBIENT_PATH = virtualLibraryLogicalPath(ambientSpec);
const STD_AMBIENT_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'packages', STD_AMBIENT_PATH),
  'utf8',
);
const RESOLVED_AMBIENT = resolveWorldAmbient('worldlifesdk.ashfox', (p) =>
  p === INDEX_PATH
    ? INDEX_SOURCE
    : (dressingSource(p) ?? (p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined)),
).ambient;

const LIFE_EMITTERS = [
  {
    preset: 'chimney_smoke' as const,
    shape: 'point' as const,
    position: [4, 12, 6] as const,
    rateScale: 1,
    seed: 'smoke_miller',
    radius: 0.7,
    stageMask: 15,
  },
  {
    preset: 'chimney_smoke' as const,
    shape: 'point' as const,
    position: [-8, 14, 2] as const,
    rateScale: 1.35,
    seed: 'smoke_forge',
    radius: 0.35,
    stageMask: 15,
  },
];

export const LIFE: AshfoxWorldLifeMeta = {
  ambientPresets: pickWorldAmbientPresets(RESOLVED_AMBIENT, LIFE_EMITTERS),
  ambientEmitters: LIFE_EMITTERS,
  residents: [
    {
      id: 'miller',
      trade: 'farmer',
      carry: 'night' as const,
      speedMps: 1.1,
      model: 'npc_farmer',
      loops: [
        {
          stages: ['noon'],
          points: [
            [0, 5, 0],
            [6, 5, 0],
            [6, 6, 4],
            [0, 5, 0],
          ],
          stops: [
            { at: 0, activity: 'door', facingDeg: 180, dwellS: 3 },
            { at: 2, activity: 'tend_field', facingDeg: 90, dwellS: 5 },
          ],
        },
        {
          stages: ['dawn'],
          points: [
            [0, 5, 0],
            [0, 5, -8],
            [0, 5, 0],
          ],
          stops: [{ at: 1, activity: 'draw_water', facingDeg: 0, dwellS: 4 }],
        },
      ],
    },
  ],
  animals: [
    {
      id: 'hen',
      species: 'chicken',
      feed: 'peck',
      scale: 0.44,
      speedMps: 0.6,
      loops: [
        {
          stages: ['dawn', 'noon', 'golden_hour'],
          points: [
            [20, 5, 20],
            [22, 5, 20],
            [20, 5, 20],
          ],
          stops: [{ at: 1, activity: 'forage', facingDeg: 45, dwellS: 3 }],
        },
      ],
    },
  ],
  flocks: [
    {
      id: 'crows',
      model: 'flock_bird',
      center: [0, 40, 0],
      radius: 12,
      count: 7,
      stages: ['noon'],
    },
  ],
  residentModels: ['npc_farmer'],
};

export const meshOf = (group: THREE.Group, name: string): THREE.Mesh => {
  const mesh = group.getObjectByName(name);
  assert.ok(mesh instanceof THREE.Mesh, `${name} is drawn`);
  return mesh;
};
export const uniformsOf = (mesh: THREE.Mesh): Record<string, THREE.IUniform> => {
  assert.ok(mesh.material instanceof THREE.ShaderMaterial);
  return mesh.material.uniforms;
};
/** The one crowd draw all residents of `archetype` share. */
export const crowdOf = (group: THREE.Group, archetype: string): THREE.InstancedMesh => {
  const root = group.getObjectByName(`life_${archetype}_crowd`);
  const mesh = root?.children.find((c) => c instanceof THREE.InstancedMesh);
  assert.ok(mesh instanceof THREE.InstancedMesh, `${archetype} residents share one crowd`);
  return mesh;
};
export const clipOf = (crowd: THREE.InstancedMesh, i: number): string =>
  NPC_CLIP_ORDER[crowd.geometry.getAttribute('aBatClip').getX(i) / NPC_CLIP_ROWS]!;
/** Controller over `life` with a synthetic kit holding exactly its archetypes. */
export const lifeOf = (
  life: AshfoxWorldLifeMeta,
  options: AshfoxWorldLifeOptions = {},
  root = new THREE.Group(),
): ReturnType<typeof createWorldLifeController> =>
  createWorldLifeController(root, life, {
    ...options,
    npcs: syntheticNpcKit(worldLifeModels(life)).kit,
  });
export const run = (
  life: ReturnType<typeof createWorldLifeController>,
  s: number,
  stage: string,
): void => {
  for (let t = 0; t < s; t += 0.05) life.update(0.05, stage);
};
