import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { extractInteriorProps, validateClosedResourceGraph } = req('./build/interiorProps.js');
const { attachWorldStructures } = req('./build/catalog.js');
const mk = (doc, bin = Buffer.alloc(0)) => {
  const j = Buffer.from(JSON.stringify(doc));
  const [jl, bl] = [(j.length + 3) & ~3, (bin.length + 3) & ~3];
  const b = Buffer.alloc(20 + jl + (bl ? 8 + bl : 0), 0x20);
  [0x46546c67, 2, b.length, jl, 0x4e4f534a].forEach((v, k) => b.writeUInt32LE(v, k * 4));
  j.copy(b, 20);
  if (bl) b.writeUInt32LE(bl, 20 + jl);
  if (bl) b.writeUInt32LE(0x004e4942, 24 + jl);
  if (bl) bin.copy(b, 28 + jl);
  return b;
};
const pr = (a, m) => ({ primitives: [{ attributes: { POSITION: a }, material: m }] });
const img = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const bin = Buffer.concat([Buffer.alloc(72), img, img, img]);
const tex = { index: 0 };
const pbr = { baseColorTexture: tex, metallicRoughnessTexture: { index: 2 } };
const doc = {
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  buffers: [{ byteLength: bin.length }],
  bufferViews: [0, 36, 72, 80, 88].map((o, k) => ({
    buffer: 0,
    byteOffset: o,
    byteLength: k < 2 ? 36 : 8,
  })),
  accessors: [0, 1].map((v) => ({ bufferView: v, componentType: 5126, count: 3, type: 'VEC3' })),
  images: [2, 3, 4].map((v) => ({ bufferView: v, mimeType: 'image/png' })),
  textures: [0, 1, 2].map((source) => ({ source })),
  materials: [
    { name: 'ext' },
    { name: 'int', pbrMetallicRoughness: pbr, emissiveTexture: { index: 1 } },
  ],
  meshes: [pr(0, 0), pr(1, 1)],
  nodes: [
    { name: 'r', translation: [3, 4, 5], mesh: 0, children: [1, 2], extras: { occlude: true } },
    { name: 'sh', mesh: 0, extras: { ashfoxRole: 'structure_shell' } },
    { name: 'ip', mesh: 1, children: [3], extras: { ashfoxRole: 'interior_props' } },
    { name: 'mug', mesh: 1 },
  ],
  animations: [1, 3].map((node, k) => ({
    name: k ? 'keep' : 'drop',
    samplers: [{ input: k, output: k }],
    channels: [{ sampler: 0, target: { node, path: 'translation' } }],
  })),
};
const res = extractInteriorProps(mk(doc, bin));
const out = JSON.parse(
  Buffer.from(res.bytes)
    .subarray(20, 20 + Buffer.from(res.bytes).readUInt32LE(12))
    .toString('utf8'),
);
const cat = [
  { id: 'w', domain: 'world' },
  { id: 's', domain: 'structure', outputHref: '/s.glb?v=full' },
];
const st = { structureInteriors: { s: { outPath: 'worlds/w/interiors/s.glb', bytes: res.bytes } } };
attachWorldStructures(cat, new Map([['w', st]]));
const empty = extractInteriorProps(
  mk({ asset: doc.asset, scene: 0, scenes: doc.scenes, nodes: [{ name: 's' }] }),
);
const got = [
  res.stats.imagesDeduped,
  res.stats.imagesKept,
  out.nodes[0].translation,
  out.nodes[0].mesh,
  out.nodes[0].extras.occlude,
  out.meshes.length,
  out.materials.length,
  out.animations.map((a) => a.name),
  empty,
  cat[1].outputHref,
];
assert.deepEqual(got, [1, 2, [3, 4, 5], undefined, true, 1, 1, ['keep'], null, '/s.glb?v=full']);
assert.match(
  cat[0].structures.s,
  /^\/media\/catalog\/worlds\/w\/interiors\/s\.glb\?v=[a-f0-9]{12}$/u,
);
assert.throws(() =>
  validateClosedResourceGraph({ ...out, meshes: [pr(99, 0)] }, res.bytes.byteLength),
);
console.log('interiorProps contract ok');
