import { testThemes } from '../support/look';
import './pointpolicy';
import './mountlights';
import './lightbounds';
import type {
  WorldNightLight,
  WorldWeatherPresetSpec,
} from '../../src/compiler/world/contractWorldEnv';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { weatherRainTarget, weatherSnowTarget } from '../../../library/sdk/spec/wetness';
import { WORLD_ATMO_TUNING } from '../../../../packages/library/sdk/spec/atmo';
import {
  type AshfoxWorldLightFixture,
  type AshfoxWorldNightLight,
  type AshfoxWorldWeatherPreset,
  LIGHT_ACTIVE_RANGE_M,
  binWorldLights,
  createWorldLighting,
  lampGlowLevel,
  selectNearbyLights,
} from '../../../../packages/library/sdk/three/adapters/v185';
import {
  placeSettlementStructures,
  type SettlementPlacement,
} from '../../../render-core/src/worldSettle';

type Same<A, B> = [A, B] extends [B, A] ? true : false;
type Precip = WorldWeatherPresetSpec['precipKind'];
const weather = ['none', 'rain', 'snow', 'ash'] as const;
const coverage: [
  Same<Precip, NonNullable<AshfoxWorldWeatherPreset['precipKind']>>,
  Same<WorldNightLight['fixture'], AshfoxWorldLightFixture>,
  Same<Pick<WorldNightLight, 'enclosure'>, Pick<AshfoxWorldNightLight, 'enclosure'>>,
  Same<(typeof weather)[number], Precip>,
] = [true, true, true, true];
assert.ok(coverage.every(Boolean));
assert.deepEqual(
  weather.map((kind) => weatherRainTarget({ precipKind: kind, precipIntensity: 1 })),
  [0, 1, 0, 0],
);
assert.deepEqual(
  weather.map((kind) => weatherSnowTarget({ precipKind: kind, precipIntensity: 1 })),
  [0, 0, 1, 0],
);

const light = (
  id: string,
  fixture: AshfoxWorldLightFixture,
  position: readonly [number, number, number],
): AshfoxWorldNightLight => ({
  id,
  sourceKind: 'poi',
  fixture,
  position,
  color: '#ffd28a',
  radius: 15,
  intensity: 52,
  shadow: true,
});

/** An avenue down +Z: lamps 25-60 m ahead, as many behind, and interiors around the camera. */
const AHEAD = Array.from({ length: 8 }, (_, i) =>
  light(`ahead_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3.1, 25 + i * 5]),
);
const BEHIND = Array.from({ length: 8 }, (_, i) =>
  light(`behind_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3.1, -25 - i * 5]),
);
const NEON = Array.from({ length: 6 }, (_, i) => light(`neon_${i}`, 'neon', [9, 3.2, 20 + i * 6]));
const INTERIOR = Array.from({ length: 12 }, (_, i) =>
  light(`room_${i}`, 'interior', [12 + (i % 3) * 2, 2, i * 3 - 18]),
);

const nightState = {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: AHEAD,
} as const;
const index = () =>
  binWorldLights({
    ...nightState,
    nightLights: [...AHEAD, ...BEHIND, ...NEON],
    interiorLights: INTERIOR,
  });

const testForwardStreetLampsWin = (): void => {
  const at = new THREE.Vector3(0, 1.7, 0);
  const forward = new THREE.Vector3(0, 0, 1);
  const picked = selectNearbyLights(index(), at, forward, 16, 1).map((c) => c.source.data.id);
  for (const lamp of AHEAD)
    assert.ok(picked.includes(lamp.id), `${lamp.id} (25-60 m ahead) stays lit`);
  const rank = (id: string) => picked.indexOf(id);
  const worstAhead = Math.max(...AHEAD.map((l) => rank(l.id)));
  for (const id of picked.filter((p) => p.startsWith('behind_') || p.startsWith('room_'))) {
    assert.ok(rank(id) > rank('ahead_0'), `${id} ranks behind the nearest forward lamp`);
  }
  assert.ok(
    BEHIND.filter((l) => rank(l.id) >= 0 && rank(l.id) < worstAhead).length <= 2,
    'only the closest behind-camera lamps may outrank far forward ones',
  );
  // Turning around flips the ranking: the avenue behind becomes the one ahead.
  const back = selectNearbyLights(index(), at, new THREE.Vector3(0, 0, -1), 16, 1).map(
    (c) => c.source.data.id,
  );
  for (const lamp of BEHIND) assert.ok(back.includes(lamp.id), `${lamp.id} lit when looked at`);
  // Outdoor lamps sleep by day; interiors keep their slots.
  const noon = selectNearbyLights(index(), at, forward, 16, 0).map((c) => c.source.data.id);
  assert.ok(noon.length > 0 && noon.every((id) => id.startsWith('room_')));
  // Lights past the active range never take a slot, whatever their own radius.
  const far = binWorldLights({
    ...nightState,
    nightLights: [{ ...AHEAD[0]!, radius: 400, position: [0, 3, LIGHT_ACTIVE_RANGE_M + 1] }],
  });
  assert.equal(selectNearbyLights(far, at, forward, 16, 1).length, 0);
};

/** The positions a one-slot runtime pool lights for a camera at `at` looking down +Z. */
const oneSlot = (
  at: readonly [number, number, number],
  nightLights: readonly AshfoxWorldNightLight[],
  indoor: Partial<Record<'interiorLights' | 'subterraneanLights', AshfoxWorldNightLight[]>>,
) => {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(...at);
  camera.lookAt(at[0], at[1], at[2] + 1);
  camera.updateMatrixWorld();
  const root = new THREE.Group();
  const lighting = createWorldLighting(
    root,
    {
      ...nightState,
      nightLights,
      ...indoor,
    },
    { maxLights: 1 },
  );
  lighting.update(camera, 0.1);
  const points = visiblePoints(root).map((p) => p.position.toArray().join(','));
  lighting.dispose();
  return points;
};

/**
 * At `maxLights: 1` a viewer inside a room or cave, 10 m from a fixture whose reach covers the
 * camera, keeps that fixture over a street lamp 30 m ahead that cannot light the room. A viewer
 * outside keeps the street lamp, however close an interior fixture's reach comes.
 */
const testIndoorReserve = (): void => {
  const at = [0, 1.7, 0] as const;
  const room = {
    ...light('room', 'interior', [10, 2, 0]),
    radius: 9,
    enclosure: { min: [-2, 0, -4], max: [14, 4, 4] },
  } satisfies AshfoxWorldNightLight;
  const cave = {
    ...light('cave', 'cave', [0, -5, 8]),
    radius: 9,
    enclosure: { min: [-3, -8, -3], max: [3, 3, 12] },
  } satisfies AshfoxWorldNightLight;
  const street = light('street', 'street_lamp', [0, 3.1, 30]);
  assert.deepEqual(oneSlot(at, [street], { interiorLights: [room] }), ['10,2,0'], 'room kept');
  assert.deepEqual(oneSlot(at, [street], { subterraneanLights: [cave] }), ['0,-5,8'], 'cave kept');
  // Within reach but not inside: no enclosure (an older manifest) or one the camera is out of.
  const { enclosure: _, ...open } = room;
  assert.deepEqual(oneSlot(at, [street], { interiorLights: [open] }), ['0,3.1,30']);
  // Out of the room's reach, the forward street lamp wins the slot back.
  const far = { ...room, position: [40, 2, 0] as const };
  assert.deepEqual(oneSlot(at, [street], { interiorLights: [far] }), ['0,3.1,30']);
  // On the pavement, 3 m from a lamp ahead and 5 m from a building fixture that reaches the
  // camera through the wall, the street lamp keeps the only slot.
  const kerbLamp = light('kerb', 'street_lamp', [0, 3.1, 2.6]);
  const wallFixture = {
    ...light('shop', 'interior', [5, 1.7, 0]),
    radius: 9,
    enclosure: { min: [3.5, 0, -4], max: [12, 6, 4] },
  } satisfies AshfoxWorldNightLight;
  assert.deepEqual(oneSlot(at, [kerbLamp], { interiorLights: [wallFixture] }), ['0,3.1,2.6']);
  // Step through the door and the shop's own fixture takes the slot.
  assert.deepEqual(oneSlot([6, 1.7, 0], [kerbLamp], { interiorLights: [wallFixture] }), [
    '5,1.7,0',
  ]);
};

/** JSON manifests are not type-checked: a light without a known fixture fails at load. */
const testFixtureContract = (): void => {
  const root = new THREE.Group();
  const child = new THREE.Group();
  root.add(child);
  let attachments = 0;
  root.addEventListener('childadded', () => attachments++);
  const load = (field: 'nightLights' | 'interiorLights', bad: unknown) => () =>
    createWorldLighting(root, { ...nightState, [field]: [bad as AshfoxWorldNightLight] });
  const { fixture: _, ...missing } = light('old_lamp', 'street_lamp', [0, 3, 10]);
  assert.throws(
    load('nightLights', missing),
    /World light "old_lamp" in worldState\.nightLights is missing "fixture"/,
  );
  const unknown = load('interiorLights', light('torch', 'torch', [0, 2, 0]));
  for (let i = 0; i < 2; i++)
    assert.throws(
      unknown,
      /World light "torch" in worldState\.interiorLights has unknown "fixture" "torch"/,
    );
  assert.throws(
    load('interiorLights', {
      ...light('box', 'interior', [0, 2, 0]),
      enclosure: { min: [0] },
    }),
    /World light "box" in worldState\.interiorLights has an invalid "enclosure"/,
  );
  assert.equal(attachments, 0);
  assert.deepEqual(root.children, [child]);
  const retry = createWorldLighting(root, nightState);
  assert.equal(attachments, 1);
  retry.dispose();
  assert.deepEqual(root.children, [child]);
};

/** Sixteen door lanterns 15-18 m ahead must not crowd out four street lamps 25-60 m ahead. */
const testDoorLanternsYield = (): void => {
  const doors = Array.from({ length: 16 }, (_, i) => ({
    ...light(`door_${i}`, 'door_lantern', [i % 2 ? 6 : -6, 1.875, 15 + i * 0.2]),
    radius: 11,
    intensity: 38,
  }));
  const lamps = [25, 37, 48, 60].map((z, i) =>
    light(`lamp_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3.1, z]),
  );
  const camera = new THREE.PerspectiveCamera();
  camera.lookAt(0, 0, 1);
  camera.updateMatrixWorld();
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [...doors, ...lamps],
  });
  lighting.update(camera, 0.1);
  const lit = new Set(visiblePoints(root).map((p) => p.position.toArray().join(',')));
  lighting.dispose();
  assert.equal(lit.size, 16, 'medieval default pool');
  for (const lamp of lamps) {
    assert.ok(lit.has(lamp.position.join(',')), `${lamp.id} keeps its slot over door lanterns`);
  }
};

const visiblePoints = (root: THREE.Object3D) =>
  root
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight && c.visible);

/** Empty indices may acquire streamed fixtures later; moving out of one bin reuses the slot. */
const testLiveRankingReuse = (): void => {
  const camera = new THREE.PerspectiveCamera();
  const root = new THREE.Group();
  const lighting = createWorldLighting(
    root,
    {
      defaultStage: 'noon',
      timeStages: [],
      weatherPresets: [],
      nightLights: [],
    },
    { maxLights: 1, shadowLights: 1 },
  );
  lighting.update(camera, 0.016);
  assert.equal(visiblePoints(root).length, 0);
  lighting.addInteriorLights([
    light('near', 'interior', [0, 2, 10]),
    light('far', 'interior', [0, 2, 140]),
  ]);
  lighting.update(camera, 0.1);
  assert.deepEqual(visiblePoints(root)[0]?.position.toArray(), [0, 2, 10]);
  camera.position.set(0, 2, 140);
  lighting.update(camera, 0.1);
  assert.deepEqual(visiblePoints(root)[0]?.position.toArray(), [0, 2, 140]);
  assert.equal(visiblePoints(root)[0]?.castShadow, true);
  lighting.dispose();

  const lightIndex = index();
  const at = new THREE.Vector3(0, 1.7, 0);
  const first = selectNearbyLights(lightIndex, at, new THREE.Vector3(0, 0, 1), 4, 1);
  const snapshot = first.map(({ source, score, distance }) => [source.data.id, score, distance]);
  selectNearbyLights(lightIndex, at, new THREE.Vector3(0, 0, -1), 4, 1);
  assert.deepEqual(
    first.map(({ source, score, distance }) => [source.data.id, score, distance]),
    snapshot,
  );
};

const testPoolsAndFade = (): void => {
  const many = Array.from({ length: 40 }, (_, i) =>
    light(`l_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3, 20 + i]),
  );
  const camera = new THREE.PerspectiveCamera();
  camera.lookAt(0, 0, 1);
  camera.updateMatrixWorld();
  const pool = (urban: boolean, quality?: 'high') => {
    const root = new THREE.Group();
    const lighting = createWorldLighting(
      root,
      {
        defaultStage: 'night',
        timeStages: [],
        weatherPresets: [],
        nightLights: many,
        ...(urban ? { urbanStageLighting: true as const } : {}),
      },
      { quality },
    );
    lighting.update(camera, 0.1);
    const lit = visiblePoints(root);
    lighting.dispose();
    return lit;
  };
  const rural = pool(false);
  assert.equal(rural.length, 16, 'medieval default pool');
  assert.equal(pool(true).length, 16, 'modern_urban also defaults to balanced');
  const urban = pool(true, 'high');
  assert.equal(urban.length, 24, 'modern_urban high pool');
  const tuning = WORLD_ATMO_TUNING;
  const fullGain = 52 * tuning.outdoorLightGain;
  assert.equal(rural[0]!.intensity, fullGain * tuning.outdoorNightLevel);
  assert.equal(urban[0]!.intensity, fullGain * tuning.outdoorUrbanNightLevel);
  // A lamp 50 m away lights at full power with its own falloff radius, not the camera range.
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [light('plaza', 'street_lamp', [0, 3.1, 50])],
  });
  lighting.update(camera, 0.1);
  const [plaza] = visiblePoints(root);
  assert.ok(plaza, 'a 50 m plaza lamp still holds its slot');
  assert.equal(plaza.intensity, fullGain * tuning.outdoorNightLevel);
  assert.ok(plaza.distance < 30, 'its falloff stays its own radius');
  lighting.setStage('golden_hour');
  lighting.update(camera, 10);
  const dusk = visiblePoints(root)[0]!.intensity;
  assert.equal(dusk, fullGain * tuning.outdoorGoldenHourLevel, 'golden-hour gain unchanged');
  camera.position.set(0, 0, -30);
  camera.updateMatrixWorld();
  lighting.update(camera, 10);
  assert.ok(visiblePoints(root)[0]!.intensity < dusk * 0.5, 'fades over 62-84 m');
  lighting.dispose();
};

const testLampGlowBinding = (): void => {
  const glow = { night: 2.6, golden_hour: 1.35, dawn: 0.45, noon: 0.15 };
  const levels = ['night', 'golden_hour', 'dawn', 'noon'].map((s) => lampGlowLevel(glow, s));
  assert.deepEqual(levels, [2.6, 1.35, 0.45, 0.15]);
  assert.equal(lampGlowLevel(glow, 'storm'), 0.15, 'unknown stages read as noon');
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, {
    defaultStage: 'noon',
    timeStages: [],
    weatherPresets: [],
    nightLights: [],
  });
  const material = new THREE.MeshStandardMaterial({
    name: 'world_scatter_emissive',
  });
  material.userData.ashfoxLampGlow = glow;
  const plain = new THREE.MeshStandardMaterial({ name: 'world_scatter' });
  const lamp = new THREE.Mesh(new THREE.BufferGeometry(), [material, plain]);
  lighting.bindWindows(lamp);
  const [bound, untouched] = lamp.material as THREE.MeshStandardMaterial[];
  assert.notEqual(bound, material, 'the shared template is cloned');
  assert.equal(untouched, plain, 'materials without glow stay shared');
  const seen: number[] = [];
  for (const stage of ['night', 'golden_hour', 'dawn', 'noon']) {
    lighting.setStage(stage);
    seen.push(bound!.emissiveIntensity);
  }
  assert.deepEqual(seen, levels, 'emissiveIntensity tracks the stage');
  assert.equal(material.emissiveIntensity, 1, 'template intensity untouched');
  assert.equal(bound!.customProgramCacheKey(), 'ashfoxLampGlow', 'own shader variant');
  assert.match(String(bound!.onBeforeCompile), /totalEmissiveRadiance \*= vColor\.rgb/);
  lighting.unbindWindows(lamp);
  lighting.dispose();
};

/**
 * A structure placed at runtime with no compiled counterpart: its `.structure.json` fixture gets
 * the enclosing room (rotated with the placement) as its enclosure, so at `maxLights: 1` a camera
 * in that room keeps the fixture and a camera on the street, still within its reach, keeps the
 * street lamp ahead. A malformed fixture in the same meta is skipped, not mounted. The smallest
 * zone holding a fixture decides before the shell: an open porch leaves it outdoor, so a camera
 * on the porch keeps the visible street lamp, and only a fixture in no zone inherits the shell.
 */
const testRuntimeMountedEnclosure = async (): Promise<void> => {
  const shopMeta = {
    schemaVersion: 1,
    bounds: { min: [-4, 0, -2], max: [4, 5, 2] },
    zones: [
      { id: 'porch', from: [-4, 0, -2], to: [4, 5, 2], enclosed: false },
      { id: 'shop', from: [-4, 0, -2], to: [4, 4, 2], enclosed: true },
    ],
    lights: [
      {
        id: 'lamp_0',
        kind: 'lantern',
        position: [0, 2.5, 0],
        color: '#ffcc88',
        intensity: 40,
        radius: 9,
      },
      {
        id: 'broken',
        kind: 'lantern',
        position: [0, 2.5],
        color: '#ffcc88',
        intensity: 40,
        radius: 9,
      },
    ],
  };
  const realFetch = globalThis.fetch;
  let meta: object = shopMeta;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => meta,
  })) as unknown as typeof fetch;
  // Across the street 3 m ahead of the shop's front wall (z = 4).
  const street = light('street', 'street_lamp', [11, 3.1, 7]);
  const mount = async (at: readonly [number, number, number], source: object = shopMeta) => {
    meta = source;
    const root = new THREE.Group();
    const lighting = createWorldLighting(
      root,
      {
        defaultStage: 'night',
        timeStages: [],
        weatherPresets: [],
        nightLights: [street],
      },
      { maxLights: 1 },
    );
    const placement: SettlementPlacement = {
      structure: 'shop',
      settlement: 'town',
      alias: 'shop_a',
      theme: testThemes.medieval_town,
      position: [10, 0, 0],
      facingDeg: 90,
    };
    const group = await placeSettlementStructures(
      [placement],
      {
        structures: { shop: 'shop.glb' },
        loadGlb: async () => ({ scene: new THREE.Group() }),
      },
      root,
    );
    const holder = group.children[0]!;
    const fixtures = (holder.userData.playable as typeof shopMeta).lights;
    assert.equal(fixtures.length, 2, 'meta reaches the mount unchanged');
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(...at);
    camera.lookAt(at[0], at[1], at[2] + 1);
    camera.updateMatrixWorld();
    lighting.update(camera, 0.1);
    const lit = visiblePoints(root).map((p) => p.position.toArray().join(','));
    lighting.dispose();
    return lit;
  };
  try {
    // Turned 90 degrees, the 8x4 shop spans x 8..12, z -4..4: z = 3 is inside only once rotated.
    // The fixture is behind this camera and the lamp is 4 m ahead, so only the enclosure keeps it.
    assert.deepEqual(await mount([11, 1.7, 3]), ['10,2.5,0'], 'indoor camera keeps the fixture');
    // On the pavement both lights reach the camera, but the street lamp keeps the only slot.
    assert.deepEqual(await mount([11, 1.7, -6]), ['11,3.1,7'], 'outdoor camera keeps the lamp');
    // An explicit open zone wins over the shell around it: on the porch the street lamp ahead
    // keeps the slot, ranked as usual, though the fixture behind reaches the camera.
    const porchMeta = { ...shopMeta, zones: [shopMeta.zones[0]] };
    assert.deepEqual(await mount([11, 1.7, 3], porchMeta), ['11,3.1,7'], 'open porch is outdoor');
    // A fixture in no declared zone inherits the shell, so the indoor camera keeps it.
    const unzonedMeta = { ...shopMeta, zones: [] };
    assert.deepEqual(await mount([11, 1.7, 3], unzonedMeta), ['10,2.5,0'], 'shell fallback');
  } finally {
    globalThis.fetch = realFetch;
  }
};

testForwardStreetLampsWin();
testPoolsAndFade();
testLiveRankingReuse();
testIndoorReserve();
testFixtureContract();
testDoorLanternsYield();
testLampGlowBinding();
const pending = testRuntimeMountedEnclosure().then(() =>
  console.log('lightpool: frustum/fixture-ranked light pool and lamp glow verified'),
);
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
