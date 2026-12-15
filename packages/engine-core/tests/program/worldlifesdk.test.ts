import { worldLifeModels } from '../../../../packages/library/sdk/spec/lifeModels';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createWorldLifeController } from '../../../../packages/library/sdk/three/adapters/v185';
import { ObservationStage } from '../../../render-core/src/worldLook';
import { resolveWorldObservationLook } from '../../../render-core/src/observation/contract';
import { environment } from '../../src/exports/worldSdk';
import { syntheticNpcKit } from '../support/npckit';
import { LIFE, meshOf, uniformsOf, crowdOf, clipOf, lifeOf, run } from '../support/worldlife';

/** Exercise the exact observation update used before drawing the capture. */
const testObservationLife = (): void => {
  const night = {
    stage: 'night',
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#0e1428',
    horizonColor: '#262f59',
    fogColor: '#1d2547',
    fogDensity: 0.0034,
    ambientRgb: [0.26, 0.31, 0.5] as const,
  };
  const look = resolveWorldObservationLook({
    weather: 'clear',
    rain: 0,
    wetness: 0,
  });
  const weather = environment.profiles[look.weather];
  const camera = new THREE.PerspectiveCamera(46, 1, 0.1, 100);
  camera.position.set(0, 12, 25);
  camera.lookAt(0, 12, 0);
  camera.updateMatrixWorld(true);
  for (const meta of [undefined, LIFE]) {
    const root = new THREE.Group();
    const life = meta ? lifeOf(meta, {}, root) : createWorldLifeController(root, undefined);
    const state = {
      ...(meta ? { life: meta } : {}),
      defaultStage: 'night',
      timeStages: [night],
      weatherPresets: [],
      nightLights: [],
    };
    const calls: string[] = [];
    const atmo: Parameters<ObservationStage['apply']>[0] = {
      setStage(stage, opts) {
        assert.equal(stage, night);
        assert.deepEqual(opts, { weatherMultiplier: weather.fogMultiplier, bake: true });
        calls.push('stage');
      },
      resetStage: () => true,
      setEnabled(enabled) {
        assert.equal(enabled, true);
        calls.push('enable');
        return true;
      },
      getSkyColor() {
        calls.push('sky');
        return new THREE.Color(night.skyColor);
      },
      updateStill(view) {
        assert.equal(view, camera);
        calls.push('update');
      },
    };
    const observer = new ObservationStage();
    assert.equal(
      observer.apply(atmo, state, 'night', look, life, camera, () => false).windSpeed,
      weather.windSpeed,
    );
    assert.deepEqual(calls, ['stage', 'enable', 'sky', 'update']);
    if (meta) {
      const { uStage, uWind } = uniformsOf(meshOf(life.group, 'ashfoxWorldParticles_puff_alpha'));
      assert.deepEqual(uStage!.value.toArray(), [0, 0, 0, 1]);
      assert.deepEqual(uWind!.value.toArray(), [
        weather.windSpeed * 0.82,
        weather.windSpeed * 0.57,
      ]);
    } else {
      assert.equal(life.agents.length, 0);
      const rainy = resolveWorldObservationLook({ weather: 'rain' });
      const multipliers: (number | undefined)[] = [];
      atmo.setStage = (_, options) => {
        multipliers.push(options?.weatherMultiplier);
      };
      for (const indoors of [false, true, false]) {
        observer.apply(atmo, state, 'night', rainy, life, camera, (...probe) => {
          assert.deepEqual(probe, [0, 12, 25, 0, 0]);
          return indoors;
        });
      }
      const outside = environment.profiles.rain.fogMultiplier;
      assert.deepEqual(multipliers, [outside, 1, outside]);
    }
    life.dispose();
  }
};

const testSmokeFollowsHourAndWind = (): void => {
  const life = lifeOf(LIFE);
  assert.equal(life.group.getObjectByName('ashfoxWorldSmoke'), undefined);
  const smoke = meshOf(life.group, 'ashfoxWorldParticles_puff_alpha');
  const geometry = smoke.geometry as THREE.InstancedBufferGeometry;
  const { uTime, uStage, uWind, uSkyTint } = uniformsOf(smoke);
  life.update(0.016, 'noon', { x: 2, z: 0 });
  assert.ok(geometry.instanceCount > 0, 'chimney puffs render through the particle bucket');
  assert.deepEqual(uStage!.value.toArray(), [0, 1, 0, 0], 'opens at the right hour');
  assert.equal(uWind!.value.x, 2);
  life.update(0.5, 'night', { x: -2, z: 0 });
  assert.ok(
    Math.abs(uStage!.value.w - 0.25) < 1e-6 && Math.abs(uStage!.value.y - 0.75) < 1e-6,
    'stage transitions fade linearly over 2 seconds',
  );
  assert.ok(uWind!.value.x > 1.0, 'a gust bends the plume instead of teleporting it');
  for (let i = 0; i < 400; i += 1) life.update(0.1, 'night', { x: -2, z: 0 });
  assert.ok(uStage!.value.w > 0.99 && uWind!.value.x < -1.99);
  assert.ok(uSkyTint!.value.x < 0.2, 'smoke is darkened by sky tint at night');
  for (let i = 0; i < 7000; i += 1) life.update(1, 'night');
  assert.ok(uTime!.value < 6300, 'shader time stays small enough to be exact');
  life.dispose();
};

const testResidentKeepsTheirDay = (): void => {
  const life = lifeOf(LIFE);
  const miller = life.agents.find((a) => a.id === 'miller')!;
  const { position } = miller;
  life.update(0, 'noon');
  const seen = new Set<string>();
  const last = new THREE.Vector3();
  for (let i = 0; i < 1200; i += 1) {
    last.copy(position);
    life.update(0.05, 'noon');
    seen.add(miller.activity);
    assert.ok(position.distanceTo(last) < 0.1, 'walks, never jumps');
    if (miller.activity === 'door') assert.ok(!miller.present, 'the door leads indoors');
    if (miller.activity !== 'tend_field') continue;
    assert.deepEqual(position.toArray(), [6, 6, 4]);
  }
  assert.deepEqual([...seen].sort(), ['door', 'tend_field', 'walk']);
  run(life, 5, 'dawn');
  run(life, 12, 'dawn');
  assert.ok(position.x === 0 && position.z <= 0, 'morning has its own errand');
  run(life, 3, 'night');
  assert.equal(miller.present, false, 'nights are spent indoors');
  assert.equal(miller.position, position, 'a game can hold on to the position');
  life.dispose();
};

const testChangeOfRouteIsNeverSeen = (): void => {
  const life = lifeOf(LIFE);
  life.update(0, 'noon');
  const body = crowdOf(life.group, 'npc_farmer');
  const miller = life.agents[0]!;
  while (!miller.present || miller.activity !== 'walk') life.update(0.05, 'noon');
  run(life, 0.5, 'noon');
  const before = miller.position.clone();
  const matrix = new THREE.Matrix4();
  const size = new THREE.Vector3();
  for (let i = 0; i < 40; i += 1) {
    life.update(0.05, 'dawn');
    body.getMatrixAt(0, matrix);
    size.setFromMatrixScale(matrix);
    const jumped = miller.position.distanceTo(before) > 0.2;
    if (jumped) assert.ok(size.x < 0.2, 'swaps routes only while out of sight');
    before.copy(miller.position);
  }
  life.dispose();
};

const testResidentClipsFollowActivity = (): void => {
  const life = lifeOf(LIFE);
  const body = crowdOf(life.group, 'npc_farmer');
  const miller = life.agents[0]!;
  const played = new Set<string>();
  for (let i = 0; i < 1200; i += 1) {
    life.update(0.05, 'noon');
    const clip = clipOf(body, 0);
    played.add(clip);
    if (miller.activity === 'walk') assert.equal(clip, 'walk', 'walking plays the walk clip');
    if (miller.activity === 'tend_field') assert.equal(clip, 'work', 'field work plays work');
  }
  assert.deepEqual([...played].sort(), ['idle', 'walk', 'work']);
  life.dispose();
};

const testProxiesAreOptionalAndCulled = (): void => {
  const { kit, releases } = syntheticNpcKit(worldLifeModels(LIFE));
  const quiet = createWorldLifeController(new THREE.Group(), LIFE, {
    proxies: false,
    npcs: kit,
  });
  quiet.update(0.016, 'noon');
  assert.equal(quiet.agents.length, 2, 'routes still run for the game to use');
  assert.equal(quiet.group.getObjectByName('ashfoxWorldLife_npcs'), undefined);
  assert.equal(releases(), 1, 'an unused kit is released at once');
  quiet.dispose();

  const life = lifeOf(LIFE, { viewRadius: 30 });
  const hen = meshOf(life.group, 'ashfoxWorldLife_chicken');
  life.update(0.016, 'noon', undefined, { x: 10, z: 10 });
  assert.equal(hen.visible, true);
  life.update(0.016, 'noon', undefined, { x: 200, z: 10 });
  assert.equal(hen.visible, false, 'nobody is drawn beyond the view radius');
  assert.equal(crowdOf(life.group, 'npc_farmer').parent!.visible, false);
  const picks = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
  assert.deepEqual(picks.intersectObject(life.group), [], 'smoke and birds never catch a click');
  life.dispose();
};

const testDisposeLeavesNothing = (): void => {
  const root = new THREE.Group();
  const { kit, releases } = syntheticNpcKit(worldLifeModels(LIFE));
  const life = createWorldLifeController(root, LIFE, { npcs: kit });
  assert.equal(life.group.parent, root);
  const freed: string[] = [];
  const owned = new Set<THREE.BufferGeometry | THREE.Material>();
  life.group.traverse((obj) => {
    if (obj instanceof THREE.Mesh) owned.add(obj.geometry).add(obj.material);
  });
  for (const res of owned) res.addEventListener('dispose', () => freed.push(res.uuid));
  life.dispose();
  life.dispose();
  life.update(0.016, 'noon');
  assert.equal(freed.length, owned.size, 'every buffer and program is released once');
  assert.equal(releases(), 1, 'the NPC kit goes back to its loader once');
  assert.deepEqual([root.children.length, life.group.children.length], [0, 0]);

  const empty = createWorldLifeController(root, undefined);
  empty.update(0.016, 'noon');
  assert.equal(empty.group.children.length, 0, 'a world without settlements costs nothing');
  empty.dispose();
};

const testResidentsFailClosed = (): void => {
  const root = new THREE.Group();
  assert.throws(() => createWorldLifeController(root, LIFE), /no loaded NPC archetypes/);
  const { kit, releases } = syntheticNpcKit(['npc_guard']);
  assert.throws(
    () => createWorldLifeController(root, LIFE, { npcs: kit }),
    /archetype "npc_farmer" is not loaded/,
  );
  assert.equal(releases(), 1, 'a rejected kit is still released');
  assert.equal(root.children.length, 0, 'nothing half-built is left behind');
};

const testSeatedResidentPlaysSit = (): void => {
  const seat = [4, 10.5, 6] as const;
  const approach = [4, 10, 8] as const;
  const life = lifeOf({
    ambientEmitters: [],
    animals: [],
    flocks: [],
    residentModels: ['npc_guard'],
    residents: [
      {
        id: 'bench_guard',
        trade: 'guard',
        carry: 'dusk' as const,
        speedMps: 1.05,
        model: 'npc_guard',
        loops: [
          {
            stages: ['noon', 'night'],
            points: [[4, 10, 9], approach, [4, 10, 9]],
            stops: [{ at: 1, activity: 'sit', facingDeg: 0, dwellS: 300, seat }],
          },
        ],
      },
    ],
  });
  run(life, 3, 'noon');
  assert.deepEqual(life.agents[0]?.position.toArray(), approach);
  assert.equal(clipOf(crowdOf(life.group, 'npc_guard'), 0), 'sit');
  life.update(0.1, 'night');
  const lanterns = meshOf(life.group, 'ashfoxWorldLife_lanterns') as THREE.InstancedMesh;
  assert.equal(lanterns.count, 0, 'a seated guard sets the lantern down');
  life.dispose();
};

const testResetRestoresInitialState = (): void => {
  const staticLife = lifeOf({
    ...LIFE,
    animals: [],
    residentModels: [],
    residents: [],
  });
  staticLife.update(1, 'noon', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  const smoke = uniformsOf(meshOf(staticLife.group, 'ashfoxWorldParticles_puff_alpha'));
  const birds = meshOf(staticLife.group, 'ashfoxWorldBirds') as THREE.InstancedMesh;
  const initialSmoke = [
    smoke.uTime!.value,
    smoke.uStage!.value.toArray(),
    smoke.uWind!.value.toArray(),
  ];
  const initialBirds = birds.instanceMatrix.array.slice();

  staticLife.update(5, 'night', { x: 4, z: 2 }, { x: 0, z: 0 }, undefined, undefined, 'rain');
  assert.notDeepEqual(
    [smoke.uTime!.value, smoke.uStage!.value.toArray(), smoke.uWind!.value.toArray()],
    initialSmoke,
  );
  assert.notDeepEqual(birds.instanceMatrix.array.slice(), initialBirds);

  staticLife.reset();
  staticLife.update(1, 'noon', { x: 1, z: 0 }, { x: 0, z: 0 }, undefined, undefined, 'clear');
  assert.deepEqual(
    [smoke.uTime!.value, smoke.uStage!.value.toArray(), smoke.uWind!.value.toArray()],
    initialSmoke,
  );
  assert.deepEqual(birds.instanceMatrix.array.slice(), initialBirds);
  staticLife.dispose();
};

testSeatedResidentPlaysSit();
testObservationLife();
testSmokeFollowsHourAndWind();
testResidentKeepsTheirDay();
testChangeOfRouteIsNeverSeen();
testResidentClipsFollowActivity();
testProxiesAreOptionalAndCulled();
testResetRestoresInitialState();
testDisposeLeavesNothing();
testResidentsFailClosed();
console.log('worldlifesdk tests ok');
