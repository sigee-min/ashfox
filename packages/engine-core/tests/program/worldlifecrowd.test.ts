import { readGameAssetsManifest } from '../../src/sdk/gameManifest';
import { VALID } from '../support/gamecases';
import { district } from '../support/district';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { testThemes } from '../support/look';
import {
  createWorldLifeController,
  worldModelBindings,
  loadWorldNpcKit,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { realNpcKit, syntheticNpcLoader } from '../support/npckit';
import { LIFE, meshOf, lifeOf, run } from '../support/worldlife';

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
const testNpcSidecarsFailClosed = async (): Promise<void> => {
  const broken = syntheticNpcLoader(new Set(['npcs/npc_guard.bat.json']));
  await assert.rejects(
    loadWorldNpcKit(
      worldModelBindings({
        residentModels: ['npc_farmer', 'npc_guard'],
        vehicles: [{ kind: 'sedan', model: 'parked_sedan' }],
      }),
      broken.loader,
    ),
    /npcs\/npc_guard\.bat\.json is missing/,
  );
  assert.equal(broken.held(), 0, 'templates loaded before the failure are released');
  const served = syntheticNpcLoader();
  let buffers = 0;
  const { fetchFn } = served.loader;
  await assert.rejects(
    loadWorldNpcKit(worldModelBindings({ residentModels: ['npc_guard'] }), {
      ...served.loader,
      fetchFn: async (input) => {
        const result = await fetchFn(input);
        if (String(input).endsWith('.json')) {
          const meta = await result.json();
          meta.clips.work.frameCount++;
          return Response.json(meta);
        }
        result.arrayBuffer = async () => {
          buffers++;
          return new ArrayBuffer(0);
        };
        return result;
      },
    }),
    /npc_guard\.clips\.work.*height/,
  );
  assert.equal(buffers, 0);
  assert.equal(served.held(), 0);
  const kit = await loadWorldNpcKit(
    worldModelBindings({ residentModels: ['npc_farmer', 'npc_guard'] }),
    served.loader,
  );
  assert.deepEqual([...kit.archetypes.keys()], ['npc_farmer', 'npc_guard']);
  assert.equal(served.held(), 2);
  const { crowd } = kit.archetypes.get('npc_guard')!;
  const manifest = (startRow: number) => {
    const doc = JSON.parse(JSON.stringify(VALID));
    doc.assets[1].crowd = {
      ...crowd,
      clips: { ...crowd.clips, work: { ...crowd.clips.work, startRow } },
    };
    return doc;
  };
  assert.doesNotThrow(() => readGameAssetsManifest(manifest(6)));
  for (const row of [7, Number.MAX_SAFE_INTEGER])
    assert.throws(() => readGameAssetsManifest(manifest(row)), /crowd\.clips\.work.*height/);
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
  const kit = await loadWorldNpcKit(worldModelBindings({ residentModels: ['npc_farmer'] }), {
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
    const archetypes = [
      ...new Set(
        (modern ? testThemes.modern_urban : testThemes.medieval_town).population.map(
          (p) => p.model,
        ),
      ),
    ].sort();
    const residents = Array.from({ length: 30 }, (_, i) => ({
      id: `r${i}`,
      trade: 'villager',
      carry: 'night' as const,
      speedMps: 1.2,
      model: archetypes[i % archetypes.length]!,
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
    const kit = await realNpcKit(worldModelBindings({ residentModels: archetypes }));
    const life = createWorldLifeController(
      root,
      { ambientEmitters: [], flocks: [], animals: [], residents, residentModels: archetypes },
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
  const sdk = path.resolve(__dirname, '../../../../packages/library/sdk/three');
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
  const { life: compiled, timeStages } = district().worldState;
  const kit = await realNpcKit(worldModelBindings(compiled));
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

const main = async (): Promise<void> => {
  await testNpcSidecarsFailClosed();
  await testNpcSidecarFetchIsUnbound();
  await testCrowdIsAFewDrawCalls();
  testNoBoxManResidue();
  await testCompiledVillageMoves();
  console.log('worldlifecrowd tests ok');
};
const pending = main();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
