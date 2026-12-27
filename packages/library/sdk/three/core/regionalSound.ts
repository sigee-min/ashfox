/**
 * The sounds of a regional world: each rule and each weather of its scene is a bed over the whole
 * world, and a rule plays while its conditions hold for the listener.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import { ambienceWeatherRegion, type WorldAmbienceWire } from '../../spec/ambience';
import { environment } from '../../spec/ambient';
import { regionalSoundHolds, type RegionalScene } from '../../spec/regionalIndex';
import { createWorldAmbience } from './worldAmbience';

import type { RoomReader } from '../../spec/acoustics';
interface RegionalSoundDeps {
  readonly spatial: RoomReader;
  /** Columns and heights of the world, in metres. */
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly water: ReadonlySet<THREE.Mesh>;
  readonly inside: (point: THREE.Vector3) => boolean;
}

const MAX_WIND = Math.max(...Object.values(environment.profiles).map((p) => p.windSpeed));

/** Weather beds grow with the strongest weather of the world that brings them. */
const weatherBeds = ({ worldState, soundscape }: RegionalScene) => {
  const scales = new Map<string, number>();
  for (const { preset, precipIntensity, windSpeed } of worldState.weatherPresets as readonly {
    readonly preset: string;
    readonly precipIntensity: number;
    readonly windSpeed: number;
  }[]) {
    scales.set(preset, Math.max(scales.get(preset) ?? 0, precipIntensity));
    scales.set('wind', Math.max(scales.get('wind') ?? 0, Math.min(windSpeed / MAX_WIND, 1)));
  }
  return [...scales].flatMap(([condition, gainScale]) => {
    const preset = soundscape.weather[condition];
    const region = ambienceWeatherRegion(condition);
    return preset && gainScale > 0 ? [{ preset, region, gainScale }] : [];
  });
};

/** Metres from `point` to the nearest water surface, as far as `limit`. */
const waterMeters = (meshes: ReadonlySet<THREE.Mesh>, point: THREE.Vector3, limit: number) => {
  const box = new THREE.Box3();
  const corner = new THREE.Vector3();
  let nearest = Infinity;
  for (const mesh of meshes) {
    const { geometry, matrixWorld } = mesh;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    box.copy(geometry.boundingBox!).applyMatrix4(matrixWorld);
    const index = geometry.index;
    if (!index || box.distanceToPoint(point) > Math.min(nearest, limit)) continue;
    const position = geometry.getAttribute('position');
    for (let at = 0; at < Math.min(index.count, geometry.drawRange.count); at += 3) {
      box.makeEmpty();
      for (let c = 0; c < 3; c += 1) {
        corner.fromBufferAttribute(position, index.getX(at + c)).applyMatrix4(matrixWorld);
        box.expandByPoint(corner);
      }
      nearest = Math.min(nearest, box.distanceToPoint(point));
    }
  }
  return nearest;
};

export const createRegionalSound = (
  pool: Parameters<typeof createWorldAmbience>[0],
  scene: RegionalScene,
  tier: Parameters<typeof createWorldAmbience>[2],
  { bounds, water, inside, spatial }: RegionalSoundDeps,
) => {
  const { rules, presets } = scene.soundscape;
  const beds = [
    ...rules.map(({ name, preset }) => ({ preset, region: name, gainScale: 1 })),
    ...weatherBeds(scene),
  ];
  const wire: WorldAmbienceWire = {
    acoustics: scene.soundscape.acoustics,
    emitters: [],
    enclosures: [],
    beds: beds.map((bed) => ({
      ...bed,
      min: [bounds.min[0], bounds.min[1] - 256, bounds.min[2]],
      max: [bounds.max[0], bounds.max[1] + 256, bounds.max[2]],
      clipPlanes: [],
      stageMask: presets[bed.preset]!.stageMask,
      seed: bed.region,
    })),
    presets,
  };
  const byName = new Map(rules.map((rule) => [rule.name, rule]));
  const reach = Math.max(0, ...rules.map((rule) => rule.nearWaterMeters ?? 0));
  const listener = new THREE.Vector3();
  let heardAt: readonly number[] | undefined;
  let heard = { waterMeters: Infinity, metersAboveSea: 0, inside: false };
  return createWorldAmbience(
    pool,
    wire,
    tier,
    (source, point, stage) => {
      const rule = 'region' in source ? byName.get(source.region) : undefined;
      if (!rule) return true;
      // The mixer asks for every source at one point: the facts of it are read once.
      if (heardAt !== point) {
        heardAt = point;
        listener.set(...point);
        heard = {
          waterMeters: reach > 0 ? waterMeters(water, listener, reach) : Infinity,
          metersAboveSea: listener.y - scene.seaLevel,
          inside: inside(listener),
        };
      }
      return regionalSoundHolds(rule, { ...heard, stage });
    },
    inside,
    spatial,
  );
};
