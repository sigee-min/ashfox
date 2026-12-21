import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const r = createRequire(import.meta.url);
const { extractInteriorProps: ex, validateClosedResourceGraph: vc } = r('./build/interiorProps.js');
const { attachWorldStructures: att } = r('./build/catalog.js');
const mk = (d, b = Buffer.alloc(0)) => {
  const j = Buffer.from(JSON.stringify(d));
  const [jl, bl] = [(j.length + 3) & ~3, (b.length + 3) & ~3];
  const o = Buffer.alloc(20 + jl + (bl ? 8 + bl : 0), 32);
  [0x46546c67, 2, o.length, jl, 0x4e4f534a].forEach((v, i) => o.writeUInt32LE(v, i * 4));
  j.copy(o, 20);
  if (bl) (o.writeUInt32LE(bl, 20 + jl), o.writeUInt32LE(0x004e4942, 24 + jl), b.copy(o, 28 + jl));
  return o;
};
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const bin = Buffer.concat([Buffer.alloc(72), png, png, png]);
const doc = JSON.parse(`{
  "asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],"buffers":[{"byteLength":96}],
  "bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":36},{"buffer":0,"byteOffset":72,"byteLength":8},{"buffer":0,"byteOffset":80,"byteLength":8},{"buffer":0,"byteOffset":88,"byteLength":8}],
  "accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"},{"bufferView":1,"componentType":5126,"count":3,"type":"VEC3"}],
  "images":[{"bufferView":2,"mimeType":"image/png"},{"bufferView":3,"mimeType":"image/png"},{"bufferView":4,"mimeType":"image/png"}],
  "textures":[{"source":0},{"source":1},{"source":2}],
  "materials":[{"name":"e"},{"name":"i","pbrMetallicRoughness":{"baseColorTexture":{"index":0},"metallicRoughnessTexture":{"index":2}},"emissiveTexture":{"index":1}}],
  "meshes":[{"primitives":[{"attributes":{"POSITION":0},"material":0}]},{"primitives":[{"attributes":{"POSITION":1},"material":1}]}],
  "nodes":[{"name":"r","translation":[3,4,5],"mesh":0,"children":[1,2],"extras":{"occlude":true}},{"name":"s","mesh":0,"extras":{"ashfoxRole":"structure_shell"}},{"name":"i","mesh":1,"children":[3],"extras":{"ashfoxRole":"interior_props"}},{"name":"m","mesh":1}],
  "animations":[{"name":"d","samplers":[{"input":0,"output":0}],"channels":[{"sampler":0,"target":{"node":1,"path":"translation"}}]},{"name":"k","samplers":[{"input":1,"output":1}],"channels":[{"sampler":0,"target":{"node":3,"path":"translation"}}]}]
}`);
const res = ex(mk(doc, bin));
const raw = Buffer.from(res.bytes);
const out = JSON.parse(raw.subarray(20, 20 + raw.readUInt32LE(12)));
const cw = { id: 'w', domain: 'world' };
const cs = { id: 's', domain: 'structure', outputHref: '/s' };
const si = { s: { outPath: 'w/i/s.glb', bytes: res.bytes } };
att([cw, cs], new Map([['w', { structureInteriors: si }]]));
const [n0, s, a] = [out.nodes[0], res.stats, out.animations.map((x) => x.name)];
const emp = ex(mk({ asset: doc.asset, scene: 0, scenes: doc.scenes, nodes: [{ name: 's' }] }));
const got = [s.imagesDeduped, s.imagesKept, out.meshes.length, out.materials.length];
const row = [...got, n0.translation, n0.mesh, n0.extras.occlude, a, emp, cs.outputHref];
assert.deepEqual(row, [1, 2, 1, 1, [3, 4, 5], undefined, true, ['k'], null, '/s']);
assert.match(cw.structures.s, /^\/media\/catalog\/w\/i\/s\.glb\?v=[a-f0-9]{12}$/u);
const bad = { ...out, meshes: [{ primitives: [{ attributes: { POSITION: 99 }, material: 0 }] }] };
assert.throws(() => vc(bad, res.bytes.byteLength));
