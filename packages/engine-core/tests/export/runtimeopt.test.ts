import assert from 'node:assert/strict';
import { compileVfxRecipe, emitVfxGlb } from '../../src';
import { createVfxGlbState } from '../../src/export/targets/gltf/vfx/vfxState';
import { linearFactor } from '../../src/textures/colorSpace';
import {
  MAX_VFX_SKIN_JOINTS,
  emitVfxSkinnedChunks,
  weldVfxPositions,
} from '../../src/export/targets/gltf/vfx/vfxSkin';
import { VFX_SHOWCASE_PRESETS } from '../../src/vfx/presets';
import { selectStageColorIndices } from '../../src/vfx/particleGeo';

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
  bufferViews: { byteOffset?: number; byteLength: number }[];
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

const accessorBytes = (doc: Doc, bin: Uint8Array, index: number, size: number): Uint8Array => {
  const acc = doc.accessors[index]!;
  const start = (doc.bufferViews[acc.bufferView]!.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  return bin.subarray(start, start + acc.count * size);
};

// 1. Particle bursts collapse into chunked rigid skinned meshes (<= 64 joints per draw call).
const flame = compileVfxRecipe(VFX_SHOWCASE_PRESETS.flame_cleave);
const flameGlb = emitVfxGlb(flame);
assert.deepEqual(emitVfxGlb(flame), flameGlb, 'skinned VFX GLB must be byte-stable');
const { doc, bin } = readGlb(flameGlb);
const skinNodes = doc.nodes.filter((n) => n.extras?.ashfoxKind === 'vfx_burst_skin');
const legacyBurstDrawCalls = flame.particleBursts.reduce(
  (sum, b) => sum + b.tracks.length * selectStageColorIndices(b.paletteColors.length).length,
  0,
);
assert.ok(skinNodes.length > 0 && legacyBurstDrawCalls >= 20);
assert.ok(
  skinNodes.length <= Math.ceil(legacyBurstDrawCalls * 0.05),
  `burst draw calls ${skinNodes.length} must be <= 5% of legacy ${legacyBurstDrawCalls}`,
);
const parents = new Map<number, number>();
doc.nodes.forEach((n, i) =>
  (n.children ?? []).forEach((c) => {
    assert.equal(parents.has(c), false, `node ${c} must have exactly one parent`);
    parents.set(c, i);
  }),
);
for (const node of skinNodes) {
  const nodeIndex = doc.nodes.indexOf(node);
  assert.ok(doc.scenes[0]!.nodes.includes(nodeIndex), 'skinned nodes are scene roots');
  assert.equal(node.translation ?? node.rotation ?? node.scale, undefined);
  const skin = doc.skins![node.skin!]!;
  assert.ok(skin.joints.length <= MAX_VFX_SKIN_JOINTS);
  const prim = doc.meshes[node.mesh!]!.primitives[0]!;
  assert.equal(doc.accessors[prim.attributes.JOINTS_0!]!.componentType, 5121);
  const weights = doc.accessors[prim.attributes.WEIGHTS_0!]!;
  assert.equal(weights.componentType, 5121);
  assert.equal(weights.normalized, true);
  const wBytes = accessorBytes(doc, bin, prim.attributes.WEIGHTS_0!, 4);
  for (let i = 0; i < wBytes.length; i += 4) {
    assert.equal(wBytes[i]! + wBytes[i + 1]! + wBytes[i + 2]! + wBytes[i + 3]!, 255);
  }
  assert.equal(doc.accessors[prim.attributes.COLOR_0!]!.componentType, 5121);
  assert.equal(prim.attributes.NORMAL, undefined, 'unlit skinned particles carry no normals');
}
const burstMaterials = new Set(skinNodes.map((n) => doc.meshes[n.mesh!]!.primitives[0]!.material));
assert.equal(burstMaterials.size, flame.particleBursts.length, 'one material per burst');
const animatedPaths = new Map<number, Set<string>>();
for (const ch of doc.animations[0]!.channels) {
  const set = animatedPaths.get(ch.target.node) ?? new Set<string>();
  assert.equal(set.has(ch.target.path), false, 'no duplicate channel per node/path');
  set.add(ch.target.path);
  animatedPaths.set(ch.target.node, set);
}

// 2. Dissolve frames share one material (alpha baked into atlas cells); alpha-only frames share
//    one material and carry flat per-frame vertex alpha.
const frameMaterials = (d: Doc, kind: RegExp): Set<number | undefined> =>
  new Set(
    d.nodes
      .filter((n) => n.mesh !== undefined && kind.test(n.name ?? ''))
      .map((n) => d.meshes[n.mesh!]!.primitives[0]!.material),
  );
assert.equal(frameMaterials(doc, /^vfx_el_main_slash_f\d+$/).size, 1);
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
const frameAlphas = fadeGlb.doc.nodes
  .filter((n) => /^vfx_el_ring_f\d+$/.test(n.name ?? ''))
  .map((n) => {
    const attr = fadeGlb.doc.meshes[n.mesh!]!.primitives[0]!.attributes.COLOR_0!;
    return accessorBytes(fadeGlb.doc, fadeGlb.bin, attr, 4)[3]!;
  });
assert.ok(frameAlphas.length >= 4);
assert.ok(frameAlphas[0]! > frameAlphas[frameAlphas.length - 1]!, 'vertex alpha fades out');

// 3. Chunking keeps every particle's stages together and reuses equal chunk meshes.
const chunkState = createVfxGlbState();
const tri = weldVfxPositions([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0], [0, 1, 2, 2, 3, 0], 1);
assert.equal(tri.positions.length, 9, 'duplicate positions weld');
const copies = Array.from({ length: 64 * 3 }, (_, i) => ({
  joint: i,
  color: linearFactor((i % 3) / 255, 0, 0),
}));
const chunkNodes = emitVfxSkinnedChunks(chunkState, tri, copies, {
  name: 'stress',
  ownerId: 'stress',
  material: 0,
  skeleton: 0,
  groupSize: 3,
});
assert.equal(chunkNodes.length, 4);
assert.ok(chunkState.skins.every((s) => s.joints.length <= 64 && s.joints.length % 3 === 0));
assert.equal(chunkState.meshes.length, 1, 'balanced equal chunks share one mesh');

// 4. Every showcase preset stays validator-clean (0 errors, 0 warnings).
const pending = (async () => {
  for (const [name, recipe] of Object.entries(VFX_SHOWCASE_PRESETS)) {
    const report = await validator.validateBytes(emitVfxGlb(compileVfxRecipe(recipe)));
    assert.equal(report.issues.numErrors, 0, `${name} validator errors`);
    assert.equal(report.issues.numWarnings, 0, `${name} validator warnings`);
  }
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
