import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
  createWorldLifeController,
  type AshfoxWorldLifeMeta,
} from '../../../../library/sdk/three/v185/worldLife';
import { compileShowcaseWorld } from '../support/showworld';

const CHIMNEY = { dawn: 1, noon: 0.4, golden_hour: 0.9, night: 0.8 };

const LIFE: AshfoxWorldLifeMeta = {
  smoke: [
    { id: 'cottage', kind: 'hearth', position: [4, 12, 6], radius: 0.35, levels: CHIMNEY },
    { id: 'smithy', kind: 'forge', position: [-8, 14, 2], radius: 0.7, levels: CHIMNEY },
  ],
  residents: [
    {
      id: 'miller',
      trade: 'farmer',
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
  flocks: [{ id: 'crows', center: [0, 40, 0], radius: 12, count: 7, stages: ['noon'] }],
};

const meshOf = (group: THREE.Group, name: string): THREE.Mesh => {
  const mesh = group.getObjectByName(name);
  assert.ok(mesh instanceof THREE.Mesh, `${name} is drawn`);
  return mesh;
};
const uniformsOf = (mesh: THREE.Mesh): Record<string, THREE.IUniform> => {
  assert.ok(mesh.material instanceof THREE.ShaderMaterial);
  return mesh.material.uniforms;
};
const run = (
  life: ReturnType<typeof createWorldLifeController>,
  s: number,
  stage: string,
): void => {
  for (let t = 0; t < s; t += 0.05) life.update(0.05, stage);
};

const testSmokeFollowsHourAndWind = (): void => {
  const life = createWorldLifeController(new THREE.Group(), LIFE, { puffs: 10 });
  const smoke = meshOf(life.group, 'ashfoxWorldSmoke');
  const geometry = smoke.geometry as THREE.InstancedBufferGeometry;
  assert.equal(geometry.instanceCount, 20, 'ten puffs over each chimney');
  const origin = geometry.getAttribute('aOrigin');
  assert.deepEqual([origin.getX(0), origin.getY(0), origin.getZ(0)], [4, 12, 6]);
  const puff = geometry.getAttribute('aPuff');
  assert.deepEqual([puff.getW(0), puff.getW(10)], [0, 1], 'a forge smokes differently');
  const births = Array.from({ length: 10 }, (_, i) => puff.getX(i));
  assert.ok(
    births.every((b, i) => b >= i / 10 && b < (i + 1) / 10),
    'puffs leave one by one',
  );

  const { uTime, uStage, uWind, uLight } = uniformsOf(smoke);
  life.update(0.016, 'noon', { x: 2, z: 0 });
  assert.deepEqual(uStage!.value.toArray(), [0, 1, 0, 0], 'opens at the right hour');
  assert.equal(uWind!.value.x, 2);
  life.update(0.1, 'night', { x: -2, z: 0 });
  assert.ok(uStage!.value.w > 0 && uStage!.value.w < 0.2, 'dusk falls gradually');
  assert.ok(uWind!.value.x > 1.5, 'a gust bends the plume instead of teleporting it');
  for (let i = 0; i < 400; i += 1) life.update(0.1, 'night', { x: -2, z: 0 });
  assert.ok(uStage!.value.w > 0.99 && uWind!.value.x < -1.99);
  assert.ok(uLight!.value.x < 0.2, 'smoke is not lit at night');
  for (let i = 0; i < 7000; i += 1) life.update(1, 'night');
  assert.ok(uTime!.value < 6300, 'shader time stays small enough to be exact');
  life.dispose();
};

const testResidentKeepsTheirDay = (): void => {
  const life = createWorldLifeController(new THREE.Group(), LIFE);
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
  const life = createWorldLifeController(new THREE.Group(), LIFE);
  life.update(0, 'noon');
  const body = meshOf(life.group, 'ashfoxWorldLife_person') as THREE.InstancedMesh;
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

const testProxiesAreOptionalAndCulled = (): void => {
  const quiet = createWorldLifeController(new THREE.Group(), LIFE, { proxies: false });
  quiet.update(0.016, 'noon');
  assert.equal(quiet.agents.length, 2, 'routes still run for the game to use');
  assert.equal(quiet.group.getObjectByName('ashfoxWorldLife_person'), undefined);
  quiet.dispose();

  const life = createWorldLifeController(new THREE.Group(), LIFE, { viewRadius: 30 });
  const hen = meshOf(life.group, 'ashfoxWorldLife_chicken');
  life.update(0.016, 'noon', undefined, { x: 10, z: 10 });
  assert.equal(hen.visible, true);
  life.update(0.016, 'noon', undefined, { x: 200, z: 10 });
  assert.equal(hen.visible, false, 'nobody is drawn beyond the view radius');
  const picks = new THREE.Raycaster(new THREE.Vector3(0, 0, 5), new THREE.Vector3(0, 0, -1));
  assert.deepEqual(picks.intersectObject(life.group), [], 'smoke and birds never catch a click');
  life.dispose();
};

const testDisposeLeavesNothing = (): void => {
  const root = new THREE.Group();
  const life = createWorldLifeController(root, LIFE);
  assert.equal(life.group.parent, root);
  const freed: string[] = [];
  let expected = 0;
  const owned = new Set<THREE.BufferGeometry | THREE.Material>();
  life.group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    owned.add(obj.geometry).add(obj.material);
  });
  for (const res of owned) {
    expected += 1;
    if (res instanceof THREE.Material) res.addEventListener('dispose', () => freed.push(res.uuid));
    else res.addEventListener('dispose', () => freed.push(res.uuid));
  }
  life.dispose();
  life.dispose();
  life.update(0.016, 'noon');
  assert.equal(freed.length, expected, 'every buffer and program is released once');
  assert.deepEqual([root.children.length, life.group.children.length], [0, 0]);

  const empty = createWorldLifeController(root, undefined);
  empty.update(0.016, 'noon');
  assert.equal(empty.group.children.length, 0, 'a world without settlements costs nothing');
  empty.dispose();
};

/** The compiled contract drives the runtime as it is, with no adapter between them. */
const testCompiledVillageMoves = (): void => {
  const { life: compiled, timeStages } = compileShowcaseWorld('thornhold_basin').worldState;
  const life = createWorldLifeController(new THREE.Group(), compiled!);
  assert.ok(life.group.children.length <= 6, 'a whole village is a handful of draw calls');
  const out = (stage: string): number => {
    run(life, 6, stage);
    assert.ok(life.agents.every((a) => a.position.toArray().every(Number.isFinite)));
    return life.agents.filter((a) => a.present).length;
  };
  const counts = Object.fromEntries(timeStages.map(({ stage }) => [stage, out(stage)]));
  assert.ok(counts.noon! > life.agents.length * 0.6, `noon is busy (${counts.noon})`);
  assert.ok(counts.night! < counts.noon! * 0.3, `night is quiet (${counts.night})`);
  assert.ok(counts.night! > 0, 'the watch is still out');
  const person = meshOf(life.group, 'ashfoxWorldLife_person') as THREE.InstancedMesh;
  assert.ok(person.geometry.getAttribute('aOutfit'), 'residents carry per-instance outfit tags');
  assert.ok(person.geometry.getAttribute('aAccent'), 'residents carry secondary garment accents');
  const stride = person.geometry.getAttribute('aStride');
  assert.equal(stride.itemSize, 4, 'stride carries gait, amplitude, sit pose, and night lantern');
  let nightLanterns = 0;
  for (let i = 0; i < stride.count; i += 1) {
    if (stride.getW(i) > 0.5) nightLanterns += 1;
  }
  assert.ok(nightLanterns > 0, 'night watch carries glowing handheld lanterns');
  life.dispose();
};

const testSeatedShadowsUseTheRenderedPose = (): void => {
  const seat = [4, 10.5, 6] as const;
  const approach = [4, 10, 8] as const;
  const life = createWorldLifeController(new THREE.Group(), {
    smoke: [],
    animals: [],
    flocks: [],
    residents: [
      {
        id: 'bench_guard',
        trade: 'guard',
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
  const body = meshOf(life.group, 'ashfoxWorldLife_person');
  assert.ok(body instanceof THREE.InstancedMesh);
  assert.ok(body.customDepthMaterial && body.customDistanceMaterial);
  assert.ok(body.material instanceof THREE.Material);
  run(life, 3, 'noon');
  const matrix = new THREE.Matrix4();
  body.getMatrixAt(0, matrix);
  const stride = body.geometry.getAttribute('aStride');
  assert.deepEqual(life.agents[0]?.position.toArray(), approach);
  assert.ok(stride.getZ(0) > 0.999);
  assert.ok(
    new THREE.Vector3()
      .setFromMatrixPosition(matrix)
      .add(new THREE.Vector3(0, 0.42, 0))
      .distanceTo(new THREE.Vector3(...seat)) < 0.01,
    'the posed hip reaches the actual bench',
  );
  assert.equal(stride.getW(0), 0, 'daytime lantern hidden');
  life.update(0.1, 'night');
  assert.equal(stride.getW(0), 1, 'night lantern visible');
  for (const [material, source] of [
    [body.material, THREE.ShaderLib.lambert],
    [body.customDepthMaterial, THREE.ShaderLib.depth],
    [body.customDistanceMaterial, THREE.ShaderLib.distance],
  ] as const) {
    const shader = { ...source } as Parameters<THREE.Material['onBeforeCompile']>[0];
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    assert.match(shader.vertexShader, /lifeMask = step\(0.5, aStride.w\)/);
    assert.match(shader.vertexShader, /transformed.yz = lifeTurn/);
    assert.match(shader.vertexShader, /transformed \*= lifeMask/);
  }
  life.dispose();
};

testSeatedShadowsUseTheRenderedPose();
testSmokeFollowsHourAndWind();
testResidentKeepsTheirDay();
testChangeOfRouteIsNeverSeen();
testProxiesAreOptionalAndCulled();
testDisposeLeavesNothing();
testCompiledVillageMoves();
console.log('worldlifesdk tests ok');
