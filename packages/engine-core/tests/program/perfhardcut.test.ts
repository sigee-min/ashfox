import assert from 'node:assert/strict';
import * as THREE from 'three';
import { generateRuntimeSdk, parseWorldSource } from '../../src';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { prepareAshfoxTemplate } from '../../../../packages/library/sdk/three/adapters/v185';
import { runBrowserModule } from '../support/chromeHarness';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { registerTest } from '../support/pending';
import { villageFiles } from '../support/sealvillages';
import { VILLAGE_SRC } from '../support/sealworlds';
import { compileTestWorld } from '../support/world';

interface GltfNode {
  readonly name?: string;
  readonly mesh?: number;
  readonly children?: readonly number[];
}
interface GltfJsonDoc {
  readonly nodes?: readonly GltfNode[];
  readonly meshes?: readonly {
    readonly name?: string;
    readonly primitives?: readonly { readonly material?: number }[];
  }[];
  readonly materials?: readonly { readonly name?: string }[];
}
const readGlbJson = (bytes: Uint8Array): GltfJsonDoc => {
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len))) as GltfJsonDoc;
};

// 1. Pure data: village+forest world audit, <=3 coalesced scatter prims/tier, leaf shells & LOD0 flora.
const prod = compileTestWorld(parseWorldSource(VILLAGE_SRC, 'perf_village.ashfox'), villageFiles);
const bundle = buildWorldGltfBundle(prod);
const audit = evaluateWorldAudit(prod, bundle);
assert.equal(audit.passed, true, `world audit failed: ${JSON.stringify(audit.hardGates)}`);

let [coalescedScatter, leafShells, floraInLod0] = [0, 0, 0];
for (const chunk of bundle.chunks) {
  const doc = readGlbJson(chunk.glbBytes);
  const nodes = doc.nodes ?? [];
  const isFlora = (n: GltfNode): boolean =>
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
for (const n of readGlbJson(bundle.horizonGlbBytes).nodes ?? [])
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

// 3. Real Chrome WebGL2 + real requestAnimationFrame: generated Three SDK streaming, decode cap,
//    real WebGL2 texture upload, batched rAF commit, forward priority, findPath & dispose settlement.
const runSdkStreamingCheck = async (): Promise<void> => {
  const manifestInput: RuntimeManifestFixture = {
    name: 'perf_sdk_test',
    assets: [{ id: 'world.vale', kind: 'world', meta: 'worlds/vale.world.json' }],
  };
  const threeFile = generateRuntimeSdk(
    'three',
    manifestInput.assets.map((a) => a.id),
  )[0]!;
  const chunks = [0, 1, 2].flatMap((cz) =>
    [0, 1, 2].map((cx) => ({
      cx,
      cz,
      boundsMin: [-48 + cx * 32, 0, -48 + cz * 32],
      boundsMax: [-16 + cx * 32, 10, -16 + cz * 32],
      heightMin: 0,
      heightMax: 10,
    })),
  );
  const worldManifest = {
    schemaVersion: 1,
    id: 'vale',
    streaming: true,
    size: 96,
    chunkSize: 32,
    chunksPerAxis: 3,
    seaLevel: 0,
    heightMin: 0,
    heightMax: 10,
    horizonFile: 'horizon.glb',
    heightBin: {
      layout: 'column_top_u16',
      samplesPerAxis: 4,
      spacing: 8,
      decodeMin: 0,
      decodeMax: 10,
    },
    navGraph: {
      nodes: [
        { id: 'n0', kind: 'road', position: [0, 0, 0] },
        { id: 'n1', kind: 'road', position: [10, 0, 0] },
        { id: 'n2', kind: 'road', position: [20, 0, 0] },
      ],
      edges: [
        { from: 'n0', to: 'n2', cost: 25, kind: 'road' },
        { from: 'n0', to: 'n1', cost: 4, kind: 'road' },
        { from: 'n1', to: 'n2', cost: 5, kind: 'road' },
      ],
    },
    chunks,
  };

  const result = await runBrowserModule<
    {
      navPath: {
        found: boolean;
        totalCost: number;
        nodeIds: readonly string[];
      };
      loaded1: number;
      loaded2: number;
      decodeOrder: readonly string[];
      peakDecodes: number;
      gpuTextures: number;
      setDrawRangeCount: number;
      disposeSettled: boolean;
      glErr: number;
    },
    {
      manifest: ReturnType<typeof gameWireFixture>;
      worldManifest: typeof worldManifest;
    }
  >(
    `${threeFile.content}
    export async function run(payload: { manifest: any; worldManifest: any }) {
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(16, 16, false);
      const makeHorizonGroup = () => {
        const g = new THREE.Group(), geom = new THREE.BufferGeometry(), verts: number[] = [], idx: number[] = [];
        let v = 0;
        for (let cz = 0; cz < 3; cz += 1) for (let cx = 0; cx < 3; cx += 1) {
          const x0 = -48 + cx * 32, z0 = -48 + cz * 32;
          verts.push(x0 + 1, 0, z0 + 1, x0 + 31, 0, z0 + 1, x0 + 31, 0, z0 + 31);
          idx.push(v, v + 1, v + 2); v += 3;
        }
        geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
        geom.setIndex(idx);
        g.add(new THREE.Mesh(geom, new THREE.MeshBasicMaterial()));
        return g;
      };
      let activeDecodes = 0, peakDecodes = 0;
      const decodeOrder: string[] = [];
      const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
      cam.position.set(16, 10, 16); cam.lookAt(64, 0, 16); cam.updateMatrixWorld(true);
      const runtime = createAshfoxRuntime({
        scene: new THREE.Scene(), renderer, camera: cam, manifest: payload.manifest,
        fetchFn: (async () => ({ ok: true, json: async () => payload.worldManifest, arrayBuffer: async () => new ArrayBuffer(32) }) as Response) as typeof fetch,
        loader: {
          loadAsync: async (url: string) => {
            if (url.includes('horizon.glb')) return { scene: makeHorizonGroup(), animations: [] };
            decodeOrder.push(url); activeDecodes += 1; peakDecodes = Math.max(peakDecodes, activeDecodes);
            await new Promise((r) => setTimeout(r, 5)); activeDecodes -= 1;
            const g = new THREE.Group();
            const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); tex.needsUpdate = true;
            g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ map: tex })));
            return { scene: g, animations: [] };
          },
        },
      });
      try {
        const world = await runtime.loadWorld('world.vale', { renderer, camera: cam, enableAtmosphere: false, enablePost: false });
        const navPath = world.findPath([0, 0], [20, 0]);
        let setDrawRangeCount = 0;
        let hzMesh: THREE.Mesh | undefined;
        world.horizon.traverse((o) => { if ((o as THREE.Mesh).isMesh) hzMesh = o as THREE.Mesh; });
        const orig = hzMesh!.geometry.setDrawRange.bind(hzMesh!.geometry);
        hzMesh!.geometry.setDrawRange = (s: number, c: number) => { setDrawRangeCount += 1; orig(s, c); };
        const p1 = world.streamAround(cam, 200);
        await new Promise((r) => setTimeout(r, 8));
        const [l1, l2] = await Promise.all([p1, world.streamAround(cam, 200)]);
        const gpuTextures = renderer.info.memory.textures;
        const world2 = await runtime.loadWorld('world.vale', { renderer, camera: cam, enableAtmosphere: false, enablePost: false });
        const pending = world2.streamAround(cam, 200);
        world2.dispose();
        const timedOut = Symbol('timeout');
        const settled = await Promise.race([pending, new Promise((r) => setTimeout(() => r(timedOut), 400))]);
        world.dispose();
        return {
          navPath, loaded1: l1.length, loaded2: l2.length, decodeOrder, peakDecodes,
          gpuTextures, setDrawRangeCount, disposeSettled: settled !== timedOut, glErr: renderer.getContext().getError(),
        };
      } finally { runtime.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
    }
    `,
    { manifest: gameWireFixture(manifestInput.assets), worldManifest },
  );
  assert.equal(result.glErr, 0);
  assert.deepEqual(
    [result.navPath.found, result.navPath.totalCost, result.navPath.nodeIds],
    [true, 9, ['n0', 'n1', 'n2']],
  );
  assert.deepEqual([result.loaded1, result.loaded2, result.decodeOrder.length], [9, 9, 9]);
  assert.ok(result.peakDecodes <= 4 && result.gpuTextures >= 9);
  assert.ok(result.setDrawRangeCount >= 4 && result.setDrawRangeCount <= 9);
  const [ahead, behind] = [
    result.decodeOrder.findIndex((u) => u.includes('c_2_1')),
    result.decodeOrder.findIndex((u) => u.includes('c_0_1')),
  ];
  assert.ok(ahead >= 0 && behind >= 0 && ahead < behind);
  assert.equal(result.disposeSettled, true);
  console.log('perfhardcut: world audit + real Chrome WebGL2/rAF SDK streaming verified');
};

registerTest(runSdkStreamingCheck());
