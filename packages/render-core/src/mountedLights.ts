import { buildingLightEffects } from '@ashfox/engine-core/exports/worldSdk';
import type { WorldProduct } from '@ashfox/engine-core';
import * as THREE from 'three';
import {
  getWorldLighting,
  hasLightPower,
  isLightPosition,
  type AshfoxWorldNightLight,
} from '../../../packages/library/sdk/three/adapters/v185';

type Settlement = WorldProduct['settlements'][number];
export type LightPlacement = Pick<Settlement['placements'][number], 'settlement' | 'alias'> & {
  readonly regime: Settlement['regime'];
};

type Fixture = Pick<AshfoxWorldNightLight, 'id' | 'position' | 'color' | 'intensity' | 'radius'> & {
  readonly kind: string;
};
const isFixture = (value: unknown): value is Fixture => {
  if (!value || typeof value !== 'object') return false;
  const f: Partial<Fixture> = value;
  return (
    typeof f.id === 'string' &&
    typeof f.kind === 'string' &&
    typeof f.color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(f.color) &&
    isLightPosition(f.position) &&
    typeof f.intensity === 'number' &&
    typeof f.radius === 'number' &&
    hasLightPower({ intensity: f.intensity, radius: f.radius })
  );
};

const frameBox = (a: unknown, b: unknown) =>
  isLightPosition(a) && isLightPosition(b)
    ? new THREE.Box3().expandByPoint(new THREE.Vector3(...a)).expandByPoint(new THREE.Vector3(...b))
    : undefined;

interface Zone {
  readonly box: THREE.Box3;
  readonly enclosed: boolean;
  readonly volume: number;
  readonly order: number;
}
const readZone = (raw: unknown, order: number): Zone[] => {
  if (!raw || typeof raw !== 'object' || !('from' in raw) || !('to' in raw)) return [];
  const box = frameBox(raw.from, raw.to);
  if (!box) return [];
  const size = box.getSize(new THREE.Vector3());
  return [
    {
      box,
      order,
      volume: size.x * size.y * size.z,
      enclosed: !('enclosed' in raw) || raw.enclosed !== false,
    },
  ];
};

type Query = (point: THREE.Vector3, best?: Zone) => Zone | undefined;

const leafQuery =
  (zones: Zone[]): Query =>
  (point, best) => {
    for (const zone of zones) {
      if (!zone.box.containsPoint(point)) continue;
      if (
        !best ||
        zone.volume < best.volume ||
        (zone.volume === best.volume && zone.order < best.order)
      )
        best = zone;
    }
    return best;
  };

// Split along the widest axis, including Y for stacked floors. Storage depends only
// on the number of zones, even for oversized or reversed metadata bounds.
const indexZones = (zones: Zone[]): Query => {
  const bounds = new THREE.Box3();
  for (const zone of zones) bounds.union(zone.box);
  if (zones.length <= 4) return leafQuery(zones);
  const { x, y, z } = bounds.getSize(new THREE.Vector3());
  const axis = x >= y && x >= z ? 'x' : y >= z ? 'y' : 'z';
  zones.sort((a, b) => a.box.min[axis] - b.box.min[axis]);
  const mid = zones.length >>> 1;
  const left = indexZones(zones.slice(0, mid)),
    right = indexZones(zones.slice(mid));
  return (point, best) => (bounds.containsPoint(point) ? right(point, left(point, best)) : best);
};

interface LocalFixture {
  readonly fixture: Fixture;
  readonly enclosure: () => THREE.Box3 | undefined;
}

/** One lazy index per loaded template. Already compiled fixtures need no enclosure query. */
export const localFixtures = (playable: unknown): readonly LocalFixture[] => {
  if (
    !playable ||
    typeof playable !== 'object' ||
    !('lights' in playable) ||
    !Array.isArray(playable.lights)
  )
    return [];
  const meta = playable as { zones?: unknown; bounds?: { min?: unknown; max?: unknown } };
  let query: Query | undefined;
  const shell = frameBox(meta.bounds?.min, meta.bounds?.max);
  const fixtures: Fixture[] = playable.lights.filter(isFixture);
  const lookup = (point: THREE.Vector3) => {
    query ??= indexZones(Array.isArray(meta.zones) ? meta.zones.flatMap(readZone) : []);
    const zone = query(point);
    if (zone) return zone.enclosed ? zone.box : null;
    return shell?.containsPoint(point) ? shell : null;
  };
  return fixtures.map((fixture) => localFixture(fixture, lookup));
};

const localFixture = (
  fixture: Fixture,
  lookup: (point: THREE.Vector3) => THREE.Box3 | null,
): LocalFixture => {
  let box: THREE.Box3 | null | undefined;
  return {
    fixture,
    enclosure() {
      if (box === undefined) box = lookup(new THREE.Vector3(...fixture.position));
      return box ?? undefined;
    },
  };
};

function* worldFixtures(
  fixtures: readonly LocalFixture[],
  matrix: THREE.Matrix4,
  prefix: string,
  regime: LightPlacement['regime'],
  has: (id: string) => boolean,
): Generator<AshfoxWorldNightLight> {
  for (const { fixture, enclosure } of fixtures) {
    const id = prefix + fixture.id;
    if (has(id)) continue;
    const point = new THREE.Vector3(...fixture.position).applyMatrix4(matrix);
    const box = enclosure()?.clone().applyMatrix4(matrix);
    yield {
      id,
      sourceKind: 'building',
      fixture: 'interior',
      position: point.toArray(),
      color: fixture.color,
      intensity: fixture.intensity,
      radius: fixture.radius,
      ...buildingLightEffects(fixture.kind, regime),
      ...(box ? { enclosure: { min: box.min.toArray(), max: box.max.toArray() } } : {}),
    };
  }
}

export const mountLights = (
  holder: THREE.Group,
  placement: LightPlacement,
  fixtures: readonly LocalFixture[],
  root: THREE.Group,
) => {
  const lighting = getWorldLighting(root);
  if (!lighting || !fixtures.length) return;
  holder.updateMatrix();
  lighting.addInteriorLights(
    worldFixtures(
      fixtures,
      holder.matrix,
      `${placement.settlement}/${placement.alias}/`,
      placement.regime,
      lighting.hasBuildingLight,
    ),
  );
};
