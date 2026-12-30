/**
 * The lamps and the emitters of the placements of a regional world, as its lighting and particles
 * take them. What an archetype declares stands in blocks from its pivot and moves with a placement.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import { lightOwnerId } from './regionalSource';
import type { VoxelContacts } from './voxel/contacts';
import type { RegionalHeader, RegionalLight, RegionalPlacement } from '../../spec/regionalIndex';
import { regionalPlacementMatrix } from './regionalDraw';
import type { WorldAmbientEmitter } from '../../spec/ambient';
import type { AshfoxWorldNightLight } from './worldTypes';

export interface RegionalFixtures {
  readonly nightLights: readonly AshfoxWorldNightLight[];
  readonly interiorLights: readonly AshfoxWorldNightLight[];
  readonly subterraneanLights: readonly AshfoxWorldNightLight[];
  readonly emitters: readonly WorldAmbientEmitter[];
}

const fixtureLights = (
  id: string,
  lights: readonly RegionalLight[] = [],
  contacts?: VoxelContacts,
) => {
  if (!contacts) return lights;
  return lights.flatMap((light) => {
    const members = light.members.filter((member) => contacts.active(id, member));
    if (members.length === light.members.length) return [light];
    return members.length
      ? [
          {
            ...light,
            members,
            intensity: (light.intensity * members.length) / light.members.length,
          },
        ]
      : [];
  });
};
const installedDesign = (
  base: RegionalHeader['archetypes'][number],
  id: string,
  contacts?: VoxelContacts,
) => contacts?.design(id, base) ?? base;
type FixtureCover = (x: number, y: number, z: number, exterior?: string) => boolean;
const fixtureGroup = (lamp: AshfoxWorldNightLight, sheltered: FixtureCover, exterior?: string) => {
  if (lamp.room) return 'interiorLights';
  // An exterior fixture follows the daylight schedule outside its own shell.
  return sheltered(...lamp.position, exterior) ? 'subterraneanLights' : 'nightLights';
};
export const regionalFixtures = (
  header: RegionalHeader,
  placements: readonly RegionalPlacement[],
  switches: ReadonlyMap<string, boolean>,
  sheltered: FixtureCover,
  contacts?: VoxelContacts,
): RegionalFixtures => {
  const lights: Record<Exclude<keyof RegionalFixtures, 'emitters'>, AshfoxWorldNightLight[]> = {
    nightLights: [],
    interiorLights: [],
    subterraneanLights: [],
  };
  const add = (lamp: AshfoxWorldNightLight, exterior?: string) =>
    lights[fixtureGroup(lamp, sheltered, exterior)].push(lamp);
  const emitters: WorldAmbientEmitter[] = [];
  const matrix = new THREE.Matrix4();
  const point = new THREE.Vector3();
  const bm = header.blockMeters;
  const moved = ([x, y, z]: RegionalLight['position']): [number, number, number] =>
    point.set(x, y, z).multiplyScalar(bm).applyMatrix4(matrix).toArray();
  for (const placement of placements) {
    const base = header.archetypes[placement.archetype]!;
    const design = installedDesign(base, placement.id, contacts);
    if (!design.lights && !design.emitters) continue;
    regionalPlacementMatrix(header, { pivot: [0, 0] }, placement, matrix);
    for (const { enclosure, position, ...light } of fixtureLights(
      placement.id,
      design.lights,
      contacts,
    )) {
      const id = lightOwnerId(placement.id, light.id);
      const source = design.interior?.rooms
        .find((r) => r.id === light.room)
        ?.emitters.find((e) => e.id === light.id);
      if (source && !(switches.get(id) ?? source.defaultOn)) continue;
      let room: AshfoxWorldNightLight['enclosure'];
      if (enclosure) {
        const [a, b] = [moved(enclosure.min), moved(enclosure.max)];
        room = {
          min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
          max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
        };
      }
      add(
        {
          ...light,
          id,
          position: moved(position),
          ...(room ? { enclosure: room } : {}),
        },
        placement.id,
      );
    }
    for (const { preset, position, radius } of design.emitters ?? []) {
      emitters.push({
        preset,
        shape: 'point',
        position: moved(position),
        ...(radius === undefined ? {} : { radius }),
        rateScale: 1,
        seed: placement.id,
      });
    }
  }
  for (const { position, ...lamp } of contacts?.lights('') ?? []) {
    add({
      ...lamp,
      position: point
        .set(...position)
        .multiplyScalar(bm)
        .toArray(),
    });
  }
  return { ...lights, emitters };
};
