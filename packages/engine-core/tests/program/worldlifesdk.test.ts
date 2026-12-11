import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

import { WORLD_NPC_ARCHETYPES } from '../../../../library/sdk/spec/worldManifest';
import {
  createWorldLifeController,
  loadWorldNpcKit,
  type AshfoxWorldLifeMeta,
  type AshfoxWorldLifeOptions,
} from '../../../../library/sdk/three/adapters/v185';
import {
  NPC_CLIP_ORDER,
  NPC_CLIP_ROWS,
  realNpcKit,
  syntheticNpcKit,
  syntheticNpcLoader,
} from '../support/npckit';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { pickWorldAmbientPresets } from '../../src/compiler/world/village/life';
import {
  WORLD_AMBIENT_STD_MODULE,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { compileShowcaseWorld } from '../support/showworld';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_AMBIENT_PATH = virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE);
const STD_AMBIENT_SOURCE = fs.readFileSync(path.join(REPO_ROOT, STD_AMBIENT_PATH), 'utf8');
const RESOLVED_AMBIENT = resolveWorldAmbient('worldlifesdk.ashfox', (p) =>
  p === STD_AMBIENT_PATH ? STD_AMBIENT_SOURCE : undefined,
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

const LIFE: AshfoxWorldLifeMeta = {
  ambientPresets: pickWorldAmbientPresets(RESOLVED_AMBIENT, LIFE_EMITTERS),
  ambientEmitters: LIFE_EMITTERS,
  residents: [
    {
      id: 'miller',
      trade: 'farmer',
      archetype: 'npc_farmer',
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
  archetypes: ['npc_farmer'],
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
/** The one crowd draw all residents of `archetype` share. */
const crowdOf = (group: THREE.Group, archetype: string): THREE.InstancedMesh => {
  const root = group.getObjectByName(`life_${archetype}_crowd`);
  const mesh = root?.children.find((c) => c instanceof THREE.InstancedMesh);
  assert.ok(mesh instanceof THREE.InstancedMesh, `${archetype} residents share one crowd`);
  return mesh;
};
const clipOf = (crowd: THREE.InstancedMesh, i: number): string =>
  NPC_CLIP_ORDER[crowd.geometry.getAttribute('aBatClip').getX(i) / NPC_CLIP_ROWS]!;
/** Count the visible Three draw ranges, not crowd handles or hidden material slots. */
const drawCallsOf = (group: THREE.Object3D): number => {
  let calls = 0;
  group.traverseVisible((obj) => {
    if (!(obj instanceof THREE.InstancedMesh) || obj.count === 0) return;
    calls += Array.isArray(obj.material)
      ? obj.geometry.groups.filter(
          (g: { count: number; materialIndex?: number }) =>
            g.count > 0 && obj.material[g.materialIndex!]?.visible,
        ).length
      : Number(obj.material.visible);
  });
  return calls;
};
/** Controller over `life` with a synthetic kit holding exactly its archetypes. */
const lifeOf = (
  life: AshfoxWorldLifeMeta,
  options: AshfoxWorldLifeOptions = {},
  root = new THREE.Group(),
): ReturnType<typeof createWorldLifeController> =>
  createWorldLifeController(root, life, {
    ...options,
    npcs: syntheticNpcKit(life.archetypes).kit,
  });
const run = (
  life: ReturnType<typeof createWorldLifeController>,
  s: number,
  stage: string,
): void => {
  for (let t = 0; t < s; t += 0.05) life.update(0.05, stage);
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
  const { kit, releases } = syntheticNpcKit(LIFE.archetypes);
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
  const { kit, releases } = syntheticNpcKit(LIFE.archetypes);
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

const testNpcSidecarsFailClosed = async (): Promise<void> => {
  const broken = syntheticNpcLoader(new Set(['npcs/npc_guard.bat.json']));
  await assert.rejects(
    loadWorldNpcKit(['npc_farmer', 'npc_guard'], broken.loader),
    /npcs\/npc_guard\.bat\.json is missing/,
  );
  assert.equal(broken.held(), 0, 'templates loaded before the failure are released');
  const served = syntheticNpcLoader();
  const kit = await loadWorldNpcKit(['npc_farmer', 'npc_guard'], served.loader);
  assert.deepEqual([...kit.archetypes.keys()], ['npc_farmer', 'npc_guard']);
  assert.equal(served.held(), 2);
  kit.release();
  kit.release();
  assert.equal(served.held(), 0, 'release is idempotent');
};

/** Browsers reject `fetch` called on any receiver but the global, as `loader.fetchFn(url)` does. */
const testNpcSidecarFetchIsUnbound = async (): Promise<void> => {
  const served = syntheticNpcLoader();
  const serve = served.loader.fetchFn;
  const receivers: unknown[] = [];
  const hostFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    receivers.push(this);
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return serve(input, init);
  } as typeof fetch;
  const kit = await loadWorldNpcKit(['npc_farmer'], {
    ...served.loader,
    fetchFn: hostFetch,
  });
  assert.deepEqual([...kit.archetypes.keys()], ['npc_farmer']);
  assert.equal(receivers.length, 2, 'both sidecars go through the host fetch');
  kit.release();
};

/** Both actual archetype families exercise multi-material visible draw ranges and disposal. */
const testCrowdIsAFewDrawCalls = async (): Promise<void> => {
  for (const modern of [false, true]) {
    const archetypes = WORLD_NPC_ARCHETYPES.filter((a) => a.startsWith('npc_commuter') === modern);
    const residents = Array.from({ length: 30 }, (_, i) => ({
      id: `r${i}`,
      trade: 'villager',
      archetype: archetypes[i % archetypes.length]!,
      loops: [
        {
          stages: ['noon'],
          points: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 0, 0],
          ] as const,
          stops: [],
        },
      ],
    }));
    const root = new THREE.Group();
    const kit = await realNpcKit(archetypes);
    const life = createWorldLifeController(
      root,
      { ambientEmitters: [], flocks: [], animals: [], residents, archetypes },
      { npcs: kit },
    );
    run(life, 2, 'noon');
    assert.equal(life.agents.filter((a) => a.present).length, 30);
    const calls = drawCallsOf(life.group);
    assert.ok(calls <= 12 && calls > archetypes.length, `${calls} actual resident draw ranges`);
    const resources = crowdResources(life.group);
    assert.ok(resources.size > archetypes.length * 4, 'real multi-material BAT crowd allocations');
    assert.ok(
      [...resources].some((r) => 'alphaTest' in r && r.alphaTest > 0 && 'map' in r && r.map),
      'real face cutout material is present',
    );
    let disposed = 0;
    for (const r of resources) {
      const mark = () => disposed++;
      if (r instanceof THREE.InstancedMesh) r.addEventListener('dispose', mark);
      else if (r instanceof THREE.Texture) r.addEventListener('dispose', mark);
      else r.addEventListener('dispose', mark);
    }
    life.dispose();
    life.dispose();
    assert.equal(disposed, resources.size, 'all real crowd GPU resources released once');
    assert.equal(root.children.length, 0);
  }
};

const crowdResources = (
  root: THREE.Object3D,
): Set<THREE.Material | THREE.BufferGeometry | THREE.Texture | THREE.InstancedMesh> => {
  const resources = new Set<
    THREE.Material | THREE.BufferGeometry | THREE.Texture | THREE.InstancedMesh
  >();
  root.traverse((obj) => {
    if (!(obj instanceof THREE.InstancedMesh)) return;
    resources.add(obj).add(obj.geometry);
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      resources.add(mat);
      if (!mat.visible || !obj.customDepthMaterial) continue;
      const shader = {
        ...THREE.ShaderLib.standard,
        uniforms: {},
      } as Parameters<THREE.Material['onBeforeCompile']>[0];
      mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      const bat = shader.uniforms.uBatTex?.value;
      assert.ok(bat instanceof THREE.DataTexture);
      resources.add(bat);
    }
    if (obj.customDepthMaterial) resources.add(obj.customDepthMaterial);
    if (obj.customDistanceMaterial) resources.add(obj.customDistanceMaterial);
  });
  return resources;
};

const BOX_MAN =
  /PERSON_BOXES|ashfoxWorldLife_person|aOutfit|aAccent|createLifeSmoke|ashfoxWorldSmoke/;

const testNoBoxManResidue = (): void => {
  const sdk = path.resolve(__dirname, '../../../../library/sdk/three');
  const files = (fs.readdirSync(sdk, { recursive: true }) as string[]).filter((f) =>
    f.endsWith('.ts'),
  );
  for (const file of files) {
    assert.doesNotMatch(fs.readFileSync(path.join(sdk, file), 'utf8'), BOX_MAN, file);
  }
  const life = lifeOf(LIFE);
  assert.equal(life.group.getObjectByName('ashfoxWorldLife_person'), undefined);
  life.dispose();
};

/** The compiled contract drives the runtime as it is, with no adapter between them. */
const testCompiledVillageMoves = async (): Promise<void> => {
  const { life: compiled, timeStages } = compileShowcaseWorld('thornhold_basin').worldState;
  const kit = await realNpcKit(compiled!.archetypes);
  const life = createWorldLifeController(new THREE.Group(), compiled, {
    npcs: kit,
  });
  const out = (stage: string): number => {
    run(life, 6, stage);
    assert.ok(life.agents.every((a) => a.position.toArray().every(Number.isFinite)));
    return life.agents.filter((a) => a.present).length;
  };
  const counts = Object.fromEntries(timeStages.map(({ stage }) => [stage, out(stage)]));
  run(life, 6, 'noon');
  const crowd = life.group.getObjectByName('ashfoxWorldLife_npcs')!;
  assert.ok(drawCallsOf(crowd) <= 12, 'a whole village is a handful of actual draw ranges');
  assert.ok(counts.noon! > life.agents.length * 0.6, `noon is busy (${counts.noon})`);
  assert.ok(counts.night! < counts.noon! * 0.3, `night is quiet (${counts.night})`);
  assert.ok(counts.night! > 0, 'the watch is still out');
  run(life, 1, 'night');
  const lanterns = meshOf(life.group, 'ashfoxWorldLife_lanterns') as THREE.InstancedMesh;
  assert.ok(lanterns.count > 0, 'night watch carries glowing handheld lanterns');
  life.dispose();
};

const testSeatedResidentPlaysSit = (): void => {
  const seat = [4, 10.5, 6] as const;
  const approach = [4, 10, 8] as const;
  const life = lifeOf({
    ambientEmitters: [],
    animals: [],
    flocks: [],
    archetypes: ['npc_guard'],
    residents: [
      {
        id: 'bench_guard',
        trade: 'guard',
        archetype: 'npc_guard',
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

const main = async (): Promise<void> => {
  testSeatedResidentPlaysSit();
  testSmokeFollowsHourAndWind();
  testResidentKeepsTheirDay();
  testChangeOfRouteIsNeverSeen();
  testResidentClipsFollowActivity();
  testProxiesAreOptionalAndCulled();
  testDisposeLeavesNothing();
  testResidentsFailClosed();
  await testNpcSidecarsFailClosed();
  await testNpcSidecarFetchIsUnbound();
  await testCrowdIsAFewDrawCalls();
  testNoBoxManResidue();
  await testCompiledVillageMoves();
  console.log('worldlifesdk tests ok');
};
const pending = main();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
