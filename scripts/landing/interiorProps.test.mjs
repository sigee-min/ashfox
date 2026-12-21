import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { extractInteriorProps, validateClosedResourceGraph } = createRequire(import.meta.url)(
  './build/interiorProps.js',
);
const { attachWorldStructures } = createRequire(import.meta.url)('./build/catalog.js');
const mkGlb = (doc, bin = Buffer.alloc(0)) => {
  const j = Buffer.from(JSON.stringify(doc));
  const jl = (j.length + 3) & ~3;
  const bl = (bin.length + 3) & ~3;
  const b = Buffer.alloc(20 + jl + (bl ? 8 + bl : 0), 0x20);
  b.writeUInt32LE(0x46546c67, 0);
  b.writeUInt32LE(2, 4);
  b.writeUInt32LE(b.length, 8);
  b.writeUInt32LE(jl, 12);
  b.writeUInt32LE(0x4e4f534a, 16);
  j.copy(b, 20);
  if (bl) {
    b.writeUInt32LE(bl, 20 + jl);
    b.writeUInt32LE(0x004e4942, 24 + jl);
    bin.copy(b, 28 + jl);
  }
  return b;
};
const pos = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
const img = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const v = (o, l) => ({ buffer: 0, byteOffset: o, byteLength: l });
const acc = (bv) => ({ bufferView: bv, componentType: 5126, count: 3, type: 'VEC3' });
const prim = (a, m) => ({ primitives: [{ attributes: { POSITION: a }, material: m }] });
const p = pos.length;
const i = img.length;
const glb = mkGlb(
  {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    buffers: [{ byteLength: p * 2 + i * 3 }],
    bufferViews: [v(0, p), v(p, p), v(p * 2, i), v(p * 2 + i, i), v(p * 2 + i * 2, i)],
    accessors: [acc(0), acc(1)],
    images: [0, 1, 2].map((k) => ({ bufferView: k + 2, mimeType: 'image/png' })),
    textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
    materials: [
      { name: 'ext' },
      {
        name: 'int',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 2 },
        },
        emissiveTexture: { index: 1 },
      },
    ],
    meshes: [prim(0, 0), prim(1, 1)],
    nodes: [
      { name: 'r', translation: [3, 4, 5], mesh: 0, children: [1, 2], extras: { occlude: true } },
      { name: 'sh', mesh: 0, extras: { ashfoxRole: 'structure_shell' } },
      { name: 'ip', mesh: 1, children: [3], extras: { ashfoxRole: 'interior_props' } },
      { name: 'mug', mesh: 1, translation: [0, 1, 0] },
    ],
    animations: [1, 3].map((n, k) => ({
      name: k ? 'keep' : 'drop',
      samplers: [{ input: k, output: k }],
      channels: [{ sampler: 0, target: { node: n, path: 'translation' } }],
    })),
  },
  Buffer.concat([pos, pos, img, img, img]),
);
const res = extractInteriorProps(glb);
const buf = Buffer.from(res.bytes);
const out = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8'));
assert.deepEqual([res.stats.imagesDeduped, res.stats.imagesKept], [1, 2]);
assert.deepEqual(
  [out.nodes[0].translation, out.nodes[0].mesh, out.nodes[0].extras.occlude],
  [[3, 4, 5], undefined, true],
);
assert.deepEqual(
  [out.meshes.length, out.materials.length, out.animations.map((a) => a.name)],
  [1, 1, ['keep']],
);
assert.throws(() =>
  validateClosedResourceGraph({ ...out, meshes: [prim(99, 0)] }, res.bytes.byteLength),
);
assert.equal(
  extractInteriorProps(
    mkGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 's' }],
    }),
  ),
  null,
);
const cat = [
  { id: 'w', domain: 'world' },
  { id: 's', domain: 'structure', outputHref: '/s.glb?v=full' },
];
attachWorldStructures(
  cat,
  new Map([
    ['w', { structureInteriors: { s: { outPath: 'worlds/w/interiors/s.glb', bytes: res.bytes } } }],
  ]),
);
assert.match(
  cat[0].structures.s,
  /^\/media\/catalog\/worlds\/w\/interiors\/s\.glb\?v=[a-f0-9]{12}$/u,
);
assert.equal(cat[1].outputHref, '/s.glb?v=full');
console.log('interiorProps contract ok');
