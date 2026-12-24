import assert from 'node:assert/strict';
import * as THREE from 'three';
import { parseWorldSource } from '../../src';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { prepareAshfoxTemplate } from '../../../../packages/library/sdk/three/adapters/v185';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { regionalFixture, REGIONAL_PAGE } from '../support/regionalworld';
import { villageFiles } from '../support/sealvillages';
import { VILLAGE_SRC } from '../support/sealworlds';
import { compileTestWorld } from '../support/world';
import { parseGlbJson, type GlbNode } from '../support/glb';

// 1. Pure data: village+forest world audit, <=3 coalesced scatter prims/tier, leaf shells & LOD0 flora.
const prod = compileTestWorld(parseWorldSource(VILLAGE_SRC, 'perf_village.ashfox'), villageFiles);
const bundle = buildWorldGltfBundle(prod);
const audit = evaluateWorldAudit(prod, bundle);
assert.equal(audit.passed, true, `world audit failed: ${JSON.stringify(audit.hardGates)}`);

let [coalescedScatter, leafShells, floraInLod0] = [0, 0, 0];
for (const chunk of bundle.chunks) {
  const doc = parseGlbJson(chunk.glbBytes);
  const nodes = doc.nodes ?? [];
  const isFlora = (n: GlbNode): boolean =>
    Boolean(n.name?.endsWith('_flora')) ||
    Boolean(
      n.mesh !== undefined &&
      doc.meshes?.[n.mesh]?.primitives?.some(
        (p) => doc.materials?.[p.material ?? -1]?.name === 'world_flora_mask',
      ),
    );
  const subtree = (rootName: string): number[] => {
    const start = nodes.findIndex((n) => n.name === rootName);
    if (start < 0) return [];
    const q = [start];
    for (let i = 0; i < q.length; i += 1) for (const c of nodes[q[i]!]?.children ?? []) q.push(c);
    return q;
  };
  for (const m of doc.meshes ?? []) {
    if (m.name?.endsWith('_scatter')) {
      assert.ok((m.primitives?.length ?? 0) >= 1 && (m.primitives?.length ?? 0) <= 3);
      coalescedScatter += 1;
    }
  }
  for (const n of nodes) if (n.name?.endsWith('_leaves')) leafShells += 1;
  for (const idx of nodes[0]?.children ?? []) if (isFlora(nodes[idx]!)) floraInLod0 += 1;
  for (const tier of ['LOD0', 'LOD1', 'LOD2']) {
    for (const idx of subtree(`c_${chunk.cx}_${chunk.cz}_${tier}`))
      assert.equal(isFlora(nodes[idx]!), false);
  }
}
for (const n of parseGlbJson(bundle.horizonGlbBytes).nodes ?? [])
  assert.equal(Boolean(n.name?.endsWith('_flora')), false);
assert.ok(coalescedScatter > 0 && leafShells > 0 && floraInLod0 > 0);

// 2. Pure data: prepareAshfoxTemplate InstancedMesh bounds & canonical ashfoxTier visibility.
{
  const root = new THREE.Group();
  const inst = new THREE.InstancedMesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ name: 'world_scatter' }),
    3,
  );
  const m = new THREE.Matrix4();
  [
    [0, 0, 0],
    [100, 0, 0],
    [0, 0, 100],
  ].forEach(([x, y, z], i) => inst.setMatrixAt(i, m.makeTranslation(x!, y!, z!)));
  inst.instanceMatrix.needsUpdate = true;
  root.add(inst);
  prepareAshfoxTemplate(root);
  assert.ok(inst.boundingSphere && inst.boundingSphere.radius > 40);
  assert.ok(inst.boundingBox && inst.boundingBox.max.x >= 99 && inst.boundingBox.max.z >= 99);
  inst.geometry.dispose();
  (inst.material as THREE.Material).dispose();

  const mk = (name: string, tier?: number) => {
    const g = new THREE.Group();
    g.name = name;
    if (tier !== undefined) g.userData.ashfoxTier = tier;
    return g;
  };
  const [lod0, lod1, nested1, lod2, nested2, named1, named2, anchor] = [
    mk('tavern_LOD0', 0),
    mk('tavern_LOD1', 1),
    mk('inst_pine_LOD1', 1),
    mk('tavern_LOD2', 2),
    mk('inst_pine_LOD2', 2),
    mk('bush_LOD1'),
    mk('bush_LOD2'),
    mk('anchor_door'),
  ];
  lod1.add(nested1);
  lod2.add(nested2);
  const lodRoot = new THREE.Group();
  lodRoot.add(lod0, lod1, lod2, named1, named2, anchor);
  prepareAshfoxTemplate(lodRoot);
  assert.deepEqual(
    [lod0, lod1, lod2, nested1, nested2, named1, named2, anchor].map((g) => g.visible),
    [true, false, false, true, true, true, true, true],
  );
}

// 3. Real Chrome WebGL2: a regional world streams through the public loader with bounded requests,
//    the tiles in view first, a path over its own ground and a dispose that settles what is pending.
const runStreamingCheck = async (): Promise<void> => {
  const result = await runBrowserModule<
    {
      requests: number;
      peak: number;
      ahead: number;
      beside: number;
      path: string;
      settled: boolean;
      glErr: number;
    },
    unknown
  >(
    `
    import * as THREE from 'three';
    import { createAshfoxRuntime } from './packages/library/sdk/three/adapters/v185';
    ${REGIONAL_PAGE}
    export async function run(fixture: any) {
      const { fetchFn, transcoder } = await regionalPage(fixture);
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(16, 16, false);
      const order: string[] = [];
      let active = 0, peak = 0;
      const counted = (async (url: string, init?: RequestInit) => {
        // A tile is read from the front of its pack; its light bricks follow from further back.
        const range = new Headers(init?.headers).get('Range');
        if (!url.includes('/tiles/') || !range?.startsWith('bytes=0-')) return fetchFn(url, init);
        order.push(url); active += 1; peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return fetchFn(url, init);
      }) as typeof fetch;
      const cam = new THREE.PerspectiveCamera(50, 1, 0.5, 4000);
      cam.position.set(0, 30, 0); cam.lookAt(100, 10, 0); cam.updateMatrixWorld(true);
      const runtime = createAshfoxRuntime({ scene: new THREE.Scene(), renderer, camera: cam, fetchFn: counted });
      const load = () => runtime.loadWorld('current.json', { transcoder, enableAtmosphere: false });
      try {
        const world = await load();
        order.length = 0; peak = 0;
        await world.streamAround(cam);
        const first = (name: string) => order.findIndex((url) => url.endsWith('/tiles/' + name + '.pack'));
        const out = { requests: order.length, peak, ahead: first('0_1_0'), beside: first('0_0_1') };
        // Two points a few blocks apart on the open ground; the middle of the fixture is sea.
        let path = 'none';
        for (let x = -80; x < 80 && path !== 'found'; x += 4) {
          if (world.isWalkableAt(x, 64) && world.isWalkableAt(x + 6, 64)) path = world.findPath([x, 64], [x + 6, 64]).status;
        }
        const second = await load();
        const pending = second.streamAround(cam);
        second.dispose();
        const late = Symbol('late');
        const settled = (await Promise.race([pending, new Promise((r) => setTimeout(() => r(late), 2000))])) !== late;
        world.dispose();
        return { ...out, path, settled, glErr: renderer.getContext().getError() };
      } finally { runtime.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }
    `,
    await regionalFixture(),
  );
  assert.equal(result.glErr, 0);
  assert.ok(result.requests > 8 && result.peak > 1 && result.peak <= 6, `requests ${result.peak}`);
  // Both are as far; without the view the one beside the eye would go first, by its x.
  assert.ok(
    result.ahead >= 0 && result.beside > result.ahead,
    `in view first ${result.ahead}/${result.beside}`,
  );
  assert.equal(result.path, 'found');
  assert.equal(result.settled, true);
  console.log('perfhardcut: world audit + real Chrome WebGL2 regional streaming verified');
};

registerTest(runStreamingCheck());
