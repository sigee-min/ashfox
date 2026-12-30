/**
 * The sounds of a regional world: each rule and each weather of its scene is a bed over the whole
 * world, and a rule plays while its conditions hold for the listener.
 *
 * Owner: three/core.
 */
import type { RegionalEnvironment } from './spatial/regional';
import type { WorldAmbienceWire } from '../../spec/ambience';
import { regionalSoundHolds, type RegionalScene } from '../../spec/regionalIndex';
import { createWorldAmbience } from './worldAmbience';

interface RegionalSoundDeps {
  readonly environment: RegionalEnvironment;
  /** Columns and heights of the world, in metres. */
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

export const createRegionalSound = (
  pool: Parameters<typeof createWorldAmbience>[0],
  scene: RegionalScene,
  tier: Parameters<typeof createWorldAmbience>[2],
  { bounds, environment }: RegionalSoundDeps,
) => {
  const { rules, presets } = scene.soundscape;
  const beds = rules.map(({ name, preset, gainScale, rainBed }) => ({
    region: name,
    preset,
    gainScale,
    rainBed,
  }));
  const wire: WorldAmbienceWire = {
    acoustics: scene.soundscape.acoustics,
    emitters: [],
    enclosures: [],
    beds: beds.map((bed) => ({
      ...bed,
      min: [bounds.min[0], bounds.min[1] - 256, bounds.min[2]],
      max: [bounds.max[0], bounds.max[1] + 256, bounds.max[2]],
      clipPlanes: [],
      seed: bed.region,
    })),
    presets,
  };
  const byName = new Map(rules.map((rule) => [rule.name, rule]));
  return createWorldAmbience(pool, wire, tier, environment, (source, point, stage, sample) => {
    const rule = 'region' in source ? byName.get(source.region) : undefined;
    return (
      !rule ||
      regionalSoundHolds(rule, {
        inside: sample.inside,
        waterMeters: sample.waterMeters,
        metersAboveSea: point[1] - scene.seaLevel,
        stage,
      })
    );
  });
};
