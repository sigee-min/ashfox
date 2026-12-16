import assert from 'node:assert/strict';
import { compileVfxRecipe, emitVfxGlb, inspectGlbPerformance } from '../../src';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { buildGlb } from '../../src/export/targets/gltf/mesh/glb';
import { compileGltfPrimitive } from '../../src/export/targets/gltf/mesh/primitive';
import { quantizeGltfDocument } from '../../src/export/targets/gltf/mesh/quantize';
import {
  readAccessorValues,
  transformNodeForBounds,
} from '../../src/export/targets/gltf/mesh/quantizeTransform';
import { readMeshWorldPositions, windingDecoderReady } from '../support/winding';

interface ValidatorReport {
  readonly issues: { readonly numErrors: number; readonly numWarnings: number };
}
const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<ValidatorReport>;
};

interface Accessor {
  bufferView: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
}
interface Primitive {
  attributes: Record<string, number>;
  material?: number;
}
interface Node {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  extras?: { ashfoxKind?: string };
}
interface Doc {
  nodes: Node[];
  meshes: { primitives: Primitive[] }[];
  skins?: { joints: number[]; skeleton?: number }[];
  accessors: Accessor[];
  bufferViews: {
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
    extensions?: {
      EXT_meshopt_compression?: {
        byteOffset?: number;
        byteLength: number;
        byteStride: number;
        count: number;
        mode: string;
        filter?: string;
      };
    };
  }[];
  materials: unknown[];
  scenes: { nodes: number[] }[];
  animations: { channels: { target: { node: number; path: string } }[] }[];
}

const readGlb = (glb: Uint8Array): { doc: Doc; bin: Uint8Array } => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  const doc = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as Doc;
  return { doc, bin: glb.subarray(20 + jsonLength + 8) };
};

const SHOWCASE_VFX = compileShowcaseVfxRecipesCached();
const eddy = compileVfxRecipe(SHOWCASE_VFX.sand_eddy);
const eddyGlb = emitVfxGlb(eddy);
assert.deepEqual(emitVfxGlb(eddy), eddyGlb, 'instanced VFX GLB must be byte-stable');
const { doc } = readGlb(eddyGlb);
const instances = doc.nodes.filter((n) => n.extras?.ashfoxKind === 'vfx_burst');
const legacyBurstDrawCalls = eddy.particleBursts.reduce(
  (sum, b) => sum + b.tracks.length * Math.min(3, b.paletteColors.length),
  0,
);
assert.ok(instances.length > 0 && legacyBurstDrawCalls >= 20);
assert.ok(
  instances.length <= Math.ceil(legacyBurstDrawCalls * 0.05),
  `burst draw calls ${instances.length} must be <= 5% of legacy ${legacyBurstDrawCalls}`,
);
const parents = new Map<number, number>();
doc.nodes.forEach((n, i) =>
  (n.children ?? []).forEach((c) => {
    assert.equal(parents.has(c), false, `node ${c} must have exactly one parent`);
    parents.set(c, i);
  }),
);
assert.equal(doc.skins, undefined);
assert.equal(instances.length, eddy.particleBursts.length);
for (const node of instances) {
  assert.ok(doc.scenes[0]!.nodes.includes(doc.nodes.indexOf(node)));
  const prim = doc.meshes[node.mesh!]!.primitives[0]!;
  assert.equal(doc.accessors[prim.attributes.POSITION!]!.count, 4);
  assert.equal(prim.attributes.JOINTS_0, undefined);
  assert.equal(prim.attributes.WEIGHTS_0, undefined);
}
const burstMaterials = new Set(instances.map((n) => doc.meshes[n.mesh!]!.primitives[0]!.material));
assert.equal(burstMaterials.size, eddy.particleBursts.length, 'one material per burst');
const animatedPaths = new Map<number, Set<string>>();
for (const ch of doc.animations[0]!.channels) {
  const set = animatedPaths.get(ch.target.node) ?? new Set<string>();
  assert.equal(set.has(ch.target.path), false, 'no duplicate channel per node/path');
  set.add(ch.target.path);
  animatedPaths.set(ch.target.node, set);
}

const assertSingleMesh = (d: Doc, id: string, vertices: number) => {
  const nodes = d.nodes.filter((n) => n.name === 'vfx_el_' + id);
  assert.equal(nodes.length, 1);
  const primitives = d.meshes[d.nodes[nodes[0]!.children![0]!]!.mesh!]!.primitives;
  assert.equal(primitives.length, 1);
  assert.equal(d.accessors[primitives[0]!.attributes.POSITION!]!.count, vertices);
  assert.equal(d.skins, undefined);
};
assertSingleMesh(doc, 'curl', eddy.elements.find((el) => el.id === 'curl')!.mesh.vertexCount);
const fade = compileVfxRecipe({
  schema: 'ashfox 1',
  kind: 'vfx',
  name: 'fade_ring',
  durationSeconds: 0.5,
  fps: 30,
  loop: 'once',
  palette: { name: 'P', core: '#ffffff', mid: '#ff8822', edge: '#992211', smoke: '#332222' },
  elements: [
    {
      id: 'ring',
      startTime: 0,
      endTime: 0.5,
      blendMode: 'blend',
      primitive: { kind: 'ring', innerRadius: 2, outerRadius: 5 },
      texture: { kind: 'ring_wave', width: 32, height: 32, blendMode: 'blend', seed: 1 },
      colorRole: 'core',
      scaleCurve: [
        { t: 0, value: 1 },
        { t: 1, value: 1 },
      ],
      alphaCurve: [
        { t: 0, value: 1 },
        { t: 1, value: 0 },
      ],
    },
  ],
  emitters: [],
});
const fadeGlb = readGlb(emitVfxGlb(fade));
assert.equal(fadeGlb.doc.materials.length, 1, 'alpha frames must share one material');
assertSingleMesh(fadeGlb.doc, 'ring', fade.elements[0]!.mesh.vertexCount);
const fadePacket = (fadeGlb.doc.materials[0] as { extras: { ashfoxEffect: { pixels: number[] } } })
  .extras.ashfoxEffect.pixels;
assert.equal(fadePacket[2], fade.elements[0]!.alphaCurve.length);
fade.elements[0]!.alphaCurve.forEach(({ t, value }, i) =>
  assert.deepEqual(fadePacket.slice(8 + i * 4, 10 + i * 4), [t, value]),
);
assert.equal(inspectGlbPerformance(emitVfxGlb(fade)).drawCalls, 1, 'a fading element is 1 draw');
const elementDraws = eddy.elements.length + instances.length;
assert.equal(inspectGlbPerformance(eddyGlb).drawCalls, elementDraws, 'one draw per element');

const stress = compileVfxRecipe({
  ...SHOWCASE_VFX.sand_eddy,
  emitters: [{ ...SHOWCASE_VFX.sand_eddy.emitters[0]!, count: 97 }],
});
const stressDoc = readGlb(emitVfxGlb(stress)).doc;
assert.equal(stressDoc.meshes.length, stress.elements.length + 1);
assert.equal(stressDoc.nodes.length, 2 * stress.elements.length + 1);
assert.equal(stressDoc.skins, undefined);
assert.equal(
  (stressDoc.materials.at(-1) as { extras: { ashfoxEffect: { count: number } } }).extras
    .ashfoxEffect.count,
  97,
);
// 4. Parent + child quantized mesh nodes preserve child world coordinates independently of parent TRS.
const assertParentChildQuantizeHierarchy = async (): Promise<void> => {
  await windingDecoderReady;
  const writer = new GltfBinaryWriter();
  const pPrim = compileGltfPrimitive(
    writer,
    [0, 0, 0, 100, 0, 0, 100, 10, 100],
    [0, 1, 0, 0, 1, 0, 0, 1, 0],
    [0, 0, 1, 0, 1, 1],
    undefined,
    0,
    [0, 1, 2],
  );
  const cPrim = compileGltfPrimitive(
    writer,
    [-3500, -1, -3500, 3500, -1, -3500, 3500, -1, 3500],
    [0, 1, 0, 0, 1, 0, 0, 1, 0],
    [0, 0, 1, 0, 1, 1],
    undefined,
    0,
    [0, 1, 2],
  );
  const quantized = quantizeGltfDocument({
    document: {
      asset: { version: '2.0', generator: 'test' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: 'terrain_parent', mesh: 0, children: [1] },
        { name: 'water_child', mesh: 1 },
      ],
      meshes: [
        { name: 'terrain_parent', primitives: [pPrim] },
        { name: 'water_child', primitives: [cPrim] },
      ],
      materials: [{ pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 } }],
      buffers: [{ byteLength: writer.byteLength }],
      bufferViews: writer.state.bufferViews,
      accessors: writer.state.accessors,
    },
    binary: writer.toUint8Array(),
  });
  // A center on the rotation axis must serialize exactly, without a one-ULP drift.
  const node = transformNodeForBounds(
    { rotation: [0.1, 0.2, 0.3, Math.sqrt(0.86)] },
    { center: [1, 2, 3], halfExtent: [1, 1, 1] },
    quantized.document,
    quantized.binary,
    writer,
  );
  assert.deepEqual(node.translation, [1, 2, 3]);
  const glb = buildGlb(quantized.document, quantized.binary);
  const rep = await validator.validateBytes(glb);
  assert.equal(rep.issues.numErrors, 0, `parent+child validator: ${JSON.stringify(rep)}`);
  const childPos = readMeshWorldPositions(glb, 'water_child');
  assert.equal(childPos.length, 9);
  assert.ok(Math.abs(childPos[0]! - -3500) < 0.25 && Math.abs(childPos[1]! - -1) < 0.05);
  assert.ok(Math.abs(childPos[6]! - 3500) < 0.25 && Math.abs(childPos[8]! - 3500) < 0.25);
};

// 5. Instanced props small enough to be written quantized still undo their chunk node's scale.
const assertInstancedChildKeepsItsPlace = (terrainSize: number): void => {
  const writer = new GltfBinaryWriter();
  const prim = (size: number) =>
    compileGltfPrimitive(
      writer,
      [0, 0, 0, size, 0, 0, size, size, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 1, 1],
      undefined,
      0,
      [0, 1, 2],
    );
  const [chunk, small] = [prim(terrainSize), prim(0.5)];
  const attributes = {
    TRANSLATION: writer.addFloatAccessor([-12, 40, -28], 3, false),
    SCALE: writer.addFloatAccessor([1, 1, 1], 3, false),
  };
  assert.equal(writer.state.accessors[small.attributes.POSITION]!.componentType, 5122);
  const { document, binary } = quantizeGltfDocument({
    document: {
      asset: { version: '2.0', generator: 'test' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: 'chunk', children: [1, 2], translation: [-32, 28, -32], scale: [32, 36, 32] },
        { name: 'bench', mesh: 1, extensions: { EXT_mesh_gpu_instancing: { attributes } } },
        { name: 'terrain', mesh: 0 },
      ],
      meshes: [
        { name: 'terrain', primitives: [chunk] },
        { name: 'bench', primitives: [small] },
      ],
      buffers: [{ byteLength: writer.byteLength }],
      bufferViews: writer.state.bufferViews,
      accessors: writer.state.accessors,
    },
    binary: writer.toUint8Array(),
  });
  const nodes = document.nodes!;
  const inst = nodes[1]!.extensions!.EXT_mesh_gpu_instancing!.attributes;
  const at = readAccessorValues(document, binary, inst.TRANSLATION);
  const size = readAccessorValues(document, binary, inst.SCALE!);
  const [t, s] = [nodes[0]!.translation!, nodes[0]!.scale!];
  [-12, 40, -28].forEach((want, i) => {
    assert.ok(Math.abs(at[i]! * s[i]! + t[i]! - want) < 1e-3, 'instance stays where it was put');
    assert.ok(Math.abs(size[i]! * s[i]! - 1) < 1e-3, 'instance keeps its size');
  });
};
assertInstancedChildKeepsItsPlace(100);
assertInstancedChildKeepsItsPlace(0.5);

// 6. Every showcase preset stays validator-clean (0 errors, 0 warnings).
const pending = (async () => {
  await assertParentChildQuantizeHierarchy();
  for (const [name, recipe] of Object.entries(SHOWCASE_VFX)) {
    const report = await validator.validateBytes(emitVfxGlb(compileVfxRecipe(recipe)));
    assert.equal(report.issues.numErrors, 0, `${name} validator errors`);
    assert.equal(report.issues.numWarnings, 0, `${name} validator warnings`);
  }
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
