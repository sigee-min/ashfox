import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createHash } from 'node:crypto';
import { makeGlb } from './worldatlas';
import {
  packSharedWorldPropAtlas,
  packSharedWorldPropAtlasInPlace,
} from '../../../../../packages/asset-build/src/packs/game/worldAtlas';
import type { GlbPrimitive } from '../../../../../packages/asset-build/src/packs/game/glbCodec';
const codec =
  require('../../../../../packages/asset-build/src/packs/game/glbCodec') as typeof import('../../../../../packages/asset-build/src/packs/game/glbCodec');
const raster =
  require('../../../../../packages/asset-build/src/packs/game/raster') as typeof import('../../../../../packages/asset-build/src/packs/game/raster');
const inspection =
  require('../../../../../packages/asset-build/src/packs/game/worldInspect') as typeof import('../../../../../packages/asset-build/src/packs/game/worldInspect');
const unit = [0, 0, 1, 0, 1, 1, 0, 1];
const png = (width: number, height: number, color: number, alpha = 255) => {
  const pixels = new Uint8Array(width * height * 4).fill(color);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = alpha;
  return raster.encodePackPng(width, height, pixels);
};
const file = (index: number, width: number, height: number, alpha = 255) => ({
  path: 'p' + index + '.glb',
  bytes: makeGlb([{ basePng: png(width, height, index, alpha), uvs: unit }]),
});
const checkPadding = () => {
  const selected = [file(1, 28, 12), file(2, 28, 12)];
  const options = { padding: 2, maxAtlasSize: 32 };
  const expected = packSharedWorldPropAtlas(selected, options);
  const skipped = [file(3, 29, 12), file(4, 12, 29), file(5, 28, 12, 128)];
  let decodes = 0;
  const decode = raster.decodePackPng;
  const spy = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    decodes++;
    return decode(bytes);
  });
  try {
    const actual = packSharedWorldPropAtlas([...skipped, ...selected], options);
    assert.equal(decodes, 3);
    assert.equal(actual.stats.propsPacked, 2);
    assert.deepEqual(actual.sharedTextures, expected.sharedTextures);
    assert.deepEqual(actual.files.slice(3), expected.files);
    skipped.forEach((f, i) => assert.equal(actual.files[i], f));
  } finally {
    spy.mock.restore();
  }
};
const checkGrouping = (count: number) => {
  const primitives = Array.from({ length: count }, () => ({
    material: 0,
    attributes: { TEXCOORD_0: 0 },
    extensions: {
      KHR_materials_variants: { mappings: [{ material: 1 }, { material: 0 }, { material: 1 }] },
    },
  }));
  const prop = sharedProp(0, 1, 1);
  const mesh = prop.gltf.meshes![0]!;
  const originals = mesh.primitives;
  mesh.primitives = [...primitives, ...originals];
  const atlas = inspection.createAtlasInspection(0, 32);
  const variants = new Set<GlbPrimitive>(primitives);
  const groups: Set<GlbPrimitive>[] = [];
  const add = Set.prototype.add;
  let additions = 0;
  const spy = mock.method(
    Set.prototype,
    'add',
    function (this: Set<GlbPrimitive>, value: GlbPrimitive) {
      if (variants.has(value)) additions++;
      if (value === primitives[0] && !this.has(value)) groups.push(this);
      return add.call(this, value);
    },
  );
  try {
    const eligible = inspection.inspectPropMaterials(prop, 0, atlas);
    assert.equal(additions, count * 4);
    // Both the default and variant materials reference unsupported extensions.
    assert.deepEqual(
      eligible.map((m) => m.matIndex),
      [2],
    );
    assert.equal(groups.length, 2);
    groups.forEach((group, index) => {
      assert.equal(group.size, count + 1);
      assert.ok(group.has(originals[index]!));
      [...group].slice(0, count).forEach((p, i) => assert.equal(p, primitives[i]));
    });
  } finally {
    spy.mock.restore();
  }
};
const sharedProp = (index: number, count: number, scale: number) => {
  const materials = [unit.map((v) => v * scale), unit, unit].map((uvs, i) => ({
    basePng: png(4, 4, i + index * 3),
    uvs,
  }));
  const prop = {
    ...codec.parseGlb(makeGlb(materials))!,
    fileIndex: index,
    path: 'p' + index + '.glb',
  };
  const primitives = prop.gltf.meshes![0]!.primitives;
  const first = primitives[0]!;
  primitives[1]!.attributes.TEXCOORD_0 = first.attributes.TEXCOORD_0!;
  prop.gltf.materials![1]!.pbrMetallicRoughness!.baseColorTexture!.extensions = {
    KHR_texture_transform: { scale: [-0.5, 0.5], offset: [1, 0] },
  };
  for (let i = 1; i < count; i++) primitives.push({ ...first });
  return prop;
};
const checkUvs = (count: number) => {
  const props = [sharedProp(0, count, 1), sharedProp(1, count, 2)];
  let reads = 0;
  const read = codec.scanVec2;
  const spy = mock.getter(codec, 'scanVec2', () => (...args: Parameters<typeof read>) => {
    reads++;
    return read(...args);
  });
  try {
    const result = packSharedWorldPropAtlasInPlace(
      props,
      props.map((p) => p.path),
    );
    assert.equal(reads, 8, 'four distinct accessor scans in inspection and four in rewrite');
    assert.equal(result.stats.texturesMerged, 5);
    assert.equal(result.stats.propsPacked, 2);
  } finally {
    spy.mock.restore();
  }
};

const orderByProp = () => {
  const inspect = inspection.inspectPropMaterials;
  // Control slot order independently of the PNG digest.
  return mock.getter(
    inspection,
    'inspectPropMaterials',
    () =>
      (...args: Parameters<typeof inspect>) =>
        inspect(...args).map((m) => ({ ...m, slotKey: String(m.propIndex).padStart(4, '0') })),
  );
};

const checkPageLimit = () => {
  const files = [file(1, 40, 8), file(2, 8, 8), file(3, 8, 8)];
  const original = files[0]!.bytes.slice();
  const order = orderByProp();
  const decode = raster.decodePackPng;
  const widths: number[] = [];
  const spy = mock.getter(raster, 'decodePackPng', () => (bytes: Uint8Array) => {
    const image = decode(bytes);
    widths.push(image!.width);
    return image;
  });
  try {
    const result = packSharedWorldPropAtlas(files, { padding: 0, maxAtlasSize: 48 });
    assert.deepEqual(widths, [8, 8]);
    assert.deepEqual(result.files[0]!.bytes, original);
    assert.equal(result.stats.propsPacked, 2);
  } finally {
    spy.mock.restore();
    order.mock.restore();
  }
};

// A full-height stack leaves a strip 32 pixels wide. All middle
// candidates fit by area, but only the final narrow fallback fits the strip.
const fragmented = (count: number) => {
  const height = 128 / count;
  const files = [
    ...Array.from({ length: count }, (_, i) => file(i, 96, height)),
    ...Array.from({ length: count }, (_, i) => file(i + count, 64, height / 2)),
    file(count * 2, 32, height),
  ];
  const pack = raster.packPaddedRects;
  let submitted = 0;
  let attempts = 0;
  const order = orderByProp();
  const spy = mock.getter(raster, 'packPaddedRects', () => (...args: Parameters<typeof pack>) => {
    attempts++;
    submitted += args[0].length;
    return pack(...args);
  });
  try {
    const result = packSharedWorldPropAtlas(files, { padding: 0, maxAtlasSize: 128 });
    assert.equal(result.stats.propsPacked, count + 1);
    for (let i = count; i < 2 * count; i++) assert.equal(result.files[i], files[i]);
    assert.notEqual(result.files.at(-1), files.at(-1));
    const hash = createHash('sha256');
    for (const f of [...result.files, ...result.sharedTextures]) hash.update(f.bytes);
    return { attempts, submitted, hash: hash.digest('hex') };
  } finally {
    order.mock.restore();
    spy.mock.restore();
  }
};
export const checkAtlasWork = () => {
  // A transparent base still carries usable data when referenced as an auxiliary.
  const transparent = png(4, 4, 12, 128);
  const shared = makeGlb(
    [
      { basePng: png(4, 4, 11), normalPng: transparent, uvs: unit },
      { basePng: transparent, uvs: unit },
    ],
    false,
    true,
  );
  const mixed = packSharedWorldPropAtlas([{ path: 'mixed.glb', bytes: shared }, file(3, 4, 4)]);
  assert.equal(mixed.stats.propsPacked, 2);
  assert.equal(mixed.stats.hasNormalAtlas, true);
  checkPadding();
  checkPageLimit();
  for (const count of [16, 32]) {
    checkGrouping(count);
    checkUvs(count);
    const run = fragmented(count);
    assert.deepEqual(fragmented(count), run);
    // All output GLBs and atlas bytes from the original full-repack implementation.
    assert.equal(
      run.hash,
      count === 16
        ? 'c554470f2bc8fa172080b25e7ce4b297e3cc143449654aec0b00757952ae8286'
        : 'bc4efb3ec2a79546f6eab93b6f1e9b86a22a23fd559757ff3bc7be63f6be5f14',
    );
    assert.ok(run.attempts <= Math.ceil(Math.log2(count)) + 2);
    assert.ok(run.submitted <= count * (Math.ceil(Math.log2(count)) + 3));
  }
};
