import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, parseWorldSource } from '../../src';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { prepareAshfoxTemplate } from '../../../../library/sdk/three/adapters/v185';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

interface GltfNode {
  readonly name?: string;
  readonly mesh?: number;
  readonly children?: readonly number[];
  readonly extensions?: {
    readonly EXT_mesh_gpu_instancing?: {
      readonly attributes?: Readonly<Record<string, number>>;
    };
  };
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
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkLen = view.getUint32(12, true);
  const jsonBytes = bytes.subarray(20, 20 + chunkLen);
  return JSON.parse(new TextDecoder().decode(jsonBytes)) as GltfJsonDoc;
};

// 1. High-dressing village + forest world: chunk scatter coalesces to <=3 prims/tier & flora is LOD0-only
const VILLAGE_SRC = `ashfox 1
world perf_village {
${VILLAGE_TREE_IMPORTS}
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 128u; chunk_size = 64u; seed = 11; sea_level = 0; ocean_floor = -16; hydrology { rivers = 1; lakes = true; } }
  region meadow { landform = continent; at = (0, 0); radius = 62; elevation = 42; climate = temperate; blend = 12; ruggedness = 0.35; }
  settlement oakford {
    at = (0, 0);
    plan = crossroads;
    center = fountain;
    dressing = high;
    buildings {
      tavern as inn;
      timber_house;
      timber_house;
    }
  }
  scatter pines { asset = scots_pine; biome = any; density = 0.7; min_spacing = 5; avoid = [settlements, water]; }
}`;

const unit = parseWorldSource(VILLAGE_SRC, 'perf_village.ashfox');
const prod = compileTestWorld(unit, {
  tavern: [14, 16, 12],
  timber_house: [10, 14, 10],
});
const bundle = buildWorldGltfBundle(prod);
const audit = evaluateWorldAudit(prod, bundle);
assert.equal(audit.passed, true, `world audit failed: ${JSON.stringify(audit.hardGates)}`);

let coalescedScatterMeshes = 0;
let leafShellCount = 0;
let floraInLod0 = 0;
for (const chunk of bundle.chunks) {
  const doc = readGlbJson(chunk.glbBytes);
  const nodes = doc.nodes ?? [];
  const nodeIsFlora = (n: GltfNode): boolean =>
    Boolean(n.name?.endsWith('_flora')) ||
    ((n.mesh !== undefined &&
      doc.meshes?.[n.mesh]?.primitives?.some(
        (p) => doc.materials?.[p.material ?? -1]?.name === 'world_flora_mask',
      )) ??
      false);
  const collectSubtree = (rootName: string): number[] => {
    const startIdx = nodes.findIndex((n) => n.name === rootName);
    if (startIdx < 0) return [];
    const out: number[] = [];
    const queue = [startIdx];
    for (let head = 0; head < queue.length; head += 1) {
      const idx = queue[head]!;
      out.push(idx);
      for (const c of nodes[idx]?.children ?? []) queue.push(c);
    }
    return out;
  };
  for (const m of doc.meshes ?? []) {
    if (m.name?.endsWith('_scatter')) {
      assert.ok(
        (m.primitives?.length ?? 0) >= 1 && (m.primitives?.length ?? 0) <= 3,
        `${chunk.glbPath} ${m.name} exceeded <=3 coalesced scatter primitives`,
      );
      coalescedScatterMeshes += 1;
    }
  }
  for (const n of nodes) {
    if (n.name?.endsWith('_leaves')) leafShellCount += 1;
  }
  for (const idx of nodes[0]?.children ?? []) {
    if (nodeIsFlora(nodes[idx]!)) floraInLod0 += 1;
  }
  for (const tier of ['LOD0', 'LOD1', 'LOD2']) {
    for (const idx of collectSubtree(`c_${chunk.cx}_${chunk.cz}_${tier}`)) {
      assert.equal(nodeIsFlora(nodes[idx]!), false, `flora must not be trapped in ${tier}`);
    }
  }
}
const hzDoc = readGlbJson(bundle.horizonGlbBytes);
for (const n of hzDoc.nodes ?? []) {
  assert.equal(Boolean(n.name?.endsWith('_flora')), false, 'flora must not appear in horizon');
}
assert.ok(
  coalescedScatterMeshes > 0,
  'sparse/village scatter coalesces into <=3 primitives per LOD tier',
);
assert.ok(leafShellCount > 0, 'terrain-fused forests emit voxel leaf_shell meshes across LODs');
assert.ok(floraInLod0 > 0, 'LOD0 must contain ground flora');

// 3. InstancedMesh bounding box/sphere spans all instance transforms in prepareAshfoxTemplate & Three SDK
const buildInstancedGroup = (): { root: THREE.Group; inst: THREE.InstancedMesh } => {
  const root = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ name: 'world_scatter' });
  const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat, 3);
  const m = new THREE.Matrix4();
  inst.setMatrixAt(0, m.makeTranslation(0, 0, 0));
  inst.setMatrixAt(1, m.makeTranslation(100, 0, 0));
  inst.setMatrixAt(2, m.makeTranslation(0, 0, 100));
  inst.instanceMatrix.needsUpdate = true;
  root.add(inst);
  return { root, inst };
};

const { root: prepRoot, inst: prepInst } = buildInstancedGroup();
prepareAshfoxTemplate(prepRoot);
assert.ok(prepInst.boundingSphere && prepInst.boundingSphere.radius > 40);
assert.ok(
  prepInst.boundingBox && prepInst.boundingBox.max.x >= 99 && prepInst.boundingBox.max.z >= 99,
);
prepInst.geometry.dispose();
(prepInst.material as THREE.Material).dispose();

// 3b. prepareAshfoxTemplate defaults LOD0 visible and hides LOD1/LOD2 on multi-tier scenes.
const lodSceneRoot = new THREE.Group();
const lod0Group = new THREE.Group();
lod0Group.name = 'tavern_LOD0';
lod0Group.userData.ashfoxTier = 0;
const lod1Group = new THREE.Group();
lod1Group.name = 'tavern_LOD1';
lod1Group.userData.ashfoxTier = 1;
const nestedScatterLod1 = new THREE.Group();
nestedScatterLod1.name = 'inst_pine_LOD1';
nestedScatterLod1.userData.ashfoxTier = 1;
lod1Group.add(nestedScatterLod1);
const lod2Group = new THREE.Group();
lod2Group.name = 'tavern_LOD2';
lod2Group.userData.ashfoxTier = 2;
const nestedScatterLod2 = new THREE.Group();
nestedScatterLod2.name = 'inst_pine_LOD2';
nestedScatterLod2.userData.ashfoxTier = 2;
lod2Group.add(nestedScatterLod2);
const namedLod1 = new THREE.Group();
namedLod1.name = 'bush_LOD1';
const namedLod2 = new THREE.Group();
namedLod2.name = 'bush_LOD2';
const anchorNode = new THREE.Group();
anchorNode.name = 'anchor_door';
lodSceneRoot.add(lod0Group, lod1Group, lod2Group, namedLod1, namedLod2, anchorNode);
prepareAshfoxTemplate(lodSceneRoot);
assert.equal(lod0Group.visible, true, 'LOD0 tier must remain visible after prepareAshfoxTemplate');
assert.equal(lod1Group.visible, false, 'LOD1 tier must be hidden after prepareAshfoxTemplate');
assert.equal(lod2Group.visible, false, 'LOD2 tier must be hidden after prepareAshfoxTemplate');
assert.equal(
  nestedScatterLod1.visible,
  true,
  'nested LOD1 scatter child must stay visible so activating parent LOD1 renders it',
);
assert.equal(
  nestedScatterLod2.visible,
  true,
  'nested LOD2 scatter child must stay visible so activating parent LOD2 renders it',
);
assert.equal(
  namedLod1.visible,
  true,
  'name-only *_LOD1 without canonical ashfoxTier must not trigger legacy name-regex fallback',
);
assert.equal(
  namedLod2.visible,
  true,
  'name-only *_LOD2 without canonical ashfoxTier must not trigger legacy name-regex fallback',
);
assert.equal(anchorNode.visible, true, 'non-tier siblings stay visible');

// 4. Generated Three SDK: loadWorld priority, <= 4 decodes, batched rAF commit, initTexture, findPath MinHeap
interface LoadedSdkModule {
  createAshfoxRuntime(opts: {
    scene: THREE.Scene;
    renderer?: THREE.WebGLRenderer;
    camera?: THREE.Camera;
    manifest: RuntimeManifestFixture;
    loader: {
      loadAsync(url: string): Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>;
    };
    fetchFn: typeof fetch;
  }): {
    loadWorld(
      id: string,
      opts?: {
        renderer?: THREE.WebGLRenderer;
        camera?: THREE.Camera;
        enableAtmosphere?: boolean;
        enablePost?: boolean;
      },
    ): Promise<{
      horizon: THREE.Object3D;
      streamAround(camera: THREE.Camera, radius?: number): Promise<readonly unknown[]>;
      findPath(
        fromXZ: readonly [number, number],
        toXZ: readonly [number, number],
      ): {
        readonly found: boolean;
        readonly totalCost: number;
        readonly nodeIds: readonly string[];
      };
      dispose(): void;
      chunks: readonly unknown[];
      dispose(): void;
    }>;
    dispose(): void;
  };
}

const runSdkStreamingCheck = async (): Promise<void> => {
  const manifestInput: RuntimeManifestFixture = {
    name: 'perf_sdk_test',
    assets: [{ id: 'world.vale', kind: 'world', meta: 'worlds/vale.world.json' }],
  };
  const threeFile = generateRuntimeSdk(
    'three',
    manifestInput.assets.map((asset) => asset.id),
  )[0]!;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-perfhardcut-'));
  try {
    const transpiled = ts.transpileModule(threeFile.content, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    const mod = { exports: {} as Record<string, unknown> };
    const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    new Function('exports', 'require', 'module', transpiled.outputText)(
      mod.exports,
      repoRequire,
      mod,
    );
    const sdk = mod.exports as unknown as LoadedSdkModule;

    const makeHorizonGroup = (): THREE.Group => {
      const g = new THREE.Group();
      const geom = new THREE.BufferGeometry();
      const verts: number[] = [];
      const indices: number[] = [];
      let v = 0;
      for (let cz = 0; cz < 3; cz += 1) {
        for (let cx = 0; cx < 3; cx += 1) {
          const x0 = -48 + cx * 32;
          const z0 = -48 + cz * 32;
          verts.push(x0 + 1, 0, z0 + 1, x0 + 31, 0, z0 + 1, x0 + 31, 0, z0 + 31);
          indices.push(v, v + 1, v + 2);
          v += 3;
        }
      }
      geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      geom.setIndex(indices);
      g.add(new THREE.Mesh(geom, new THREE.MeshBasicMaterial()));
      return g;
    };

    const chunks = [];
    for (let cz = 0; cz < 3; cz += 1) {
      for (let cx = 0; cx < 3; cx += 1) {
        chunks.push({
          cx,
          cz,
          boundsMin: [-48 + cx * 32, 0, -48 + cz * 32],
          boundsMax: [-16 + cx * 32, 10, -16 + cz * 32],
          heightMin: 0,
          heightMax: 10,
        });
      }
    }
    const worldManifest = {
      schemaVersion: 2,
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

    let activeDecodes = 0;
    let peakDecodes = 0;
    const decodeOrder: string[] = [];
    const initializedTex = new Set<THREE.Texture>();
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
    cam.position.set(16, 10, 16);
    cam.lookAt(64, 0, 16);
    cam.updateMatrixWorld(true);

    const mockRenderer = {
      initTexture: (tex: THREE.Texture) => {
        initializedTex.add(tex);
      },
    } as unknown as THREE.WebGLRenderer;

    const scene = new THREE.Scene();
    const runtime = sdk.createAshfoxRuntime({
      scene,
      renderer: mockRenderer,
      camera: cam,
      manifest: gameWireFixture(manifestInput.assets),
      fetchFn: (async () =>
        ({
          ok: true,
          json: async () => worldManifest,
          arrayBuffer: async () => new ArrayBuffer(32),
        }) as Response) as typeof fetch,
      loader: {
        loadAsync: async (url: string) => {
          if (url.includes('horizon.glb')) {
            return { scene: makeHorizonGroup(), animations: [] };
          }
          decodeOrder.push(url);
          activeDecodes += 1;
          peakDecodes = Math.max(peakDecodes, activeDecodes);
          await new Promise((r) => setTimeout(r, 5));
          activeDecodes -= 1;
          const g = new THREE.Group();
          const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
          const m = new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshStandardMaterial({ map: tex }),
          );
          g.add(m);
          return { scene: g, animations: [] };
        },
      },
    });

    const world = await runtime.loadWorld('world.vale', {
      renderer: mockRenderer,
      camera: cam,
      enableAtmosphere: false,
      enablePost: false,
    });
    const navPath = world.findPath([0, 0], [20, 0]);
    assert.equal(navPath.found, true);
    assert.equal(navPath.totalCost, 9);
    assert.deepEqual(navPath.nodeIds, ['n0', 'n1', 'n2']);

    let setDrawRangeCount = 0;
    let hzMesh: THREE.Mesh | undefined;
    world.horizon.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) hzMesh = o as THREE.Mesh;
    });
    const origSetDrawRange = hzMesh!.geometry.setDrawRange.bind(hzMesh!.geometry);
    hzMesh!.geometry.setDrawRange = (start: number, count: number) => {
      setDrawRangeCount += 1;
      origSetDrawRange(start, count);
    };

    const gGlobal = globalThis as {
      requestAnimationFrame?: (cb: FrameRequestCallback) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    const prevRaf = gGlobal.requestAnimationFrame;
    const prevCancelRaf = gGlobal.cancelAnimationFrame;
    const rafFrames: number[] = [];
    gGlobal.requestAnimationFrame = (cb) => {
      rafFrames.push(1);
      return Number(setTimeout(() => cb(performance.now()), 20));
    };
    gGlobal.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      const p1 = world.streamAround(cam, 200);
      await new Promise((r) => setTimeout(r, 8));
      const p2 = world.streamAround(cam, 200);
      const [loaded1, loaded2] = await Promise.all([p1, p2]);
      assert.equal(loaded1.length, 9);
      assert.equal(loaded2.length, 9);
      assert.equal(
        decodeOrder.length,
        9,
        'overlapping streamAround must reuse inFlight across commit',
      );
      assert.ok(peakDecodes <= 4, `chunk decode concurrency ${peakDecodes} exceeded 4`);
      assert.ok(initializedTex.size >= 9, 'chunk textures must be pre-initialized via initTexture');
      assert.ok(
        rafFrames.length >= 4,
        `expected <=2 chunks/frame batching across ${rafFrames.length} frames`,
      );
      assert.equal(
        setDrawRangeCount,
        rafFrames.length,
        'horizonTiles.refresh must run once per commit batch, not once per chunk',
      );
      const aheadIdx = decodeOrder.findIndex((u) => u.includes('c_2_1'));
      const behindIdx = decodeOrder.findIndex((u) => u.includes('c_0_1'));
      assert.ok(
        aheadIdx >= 0 && behindIdx >= 0 && aheadIdx < behindIdx,
        'forward chunk prioritized',
      );
      const world2 = await runtime.loadWorld('world.vale', {
        renderer: mockRenderer,
        camera: cam,
        enableAtmosphere: false,
        enablePost: false,
      });
      const pendingStream = world2.streamAround(cam, 200);
      world2.dispose();
      const timedOut = Symbol('timeout');
      const settled = await Promise.race([
        pendingStream,
        new Promise((r) => setTimeout(() => r(timedOut), 400)),
      ]);
      assert.notEqual(settled, timedOut, 'dispose() must settle queued decodeQueue promises');
    } finally {
      gGlobal.requestAnimationFrame = prevRaf;
      gGlobal.cancelAnimationFrame = prevCancelRaf;
      world.dispose();
      runtime.dispose();
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runSdkStreamingCheck();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
