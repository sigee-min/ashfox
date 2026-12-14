import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
} from '../../src';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { adaptProjectForExport } from '../../src/export/adapter';
import type { ExportBundle } from '../../src/export/contract';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { createGltfBundle, glbBundleContent } from '../../src/export/targets/gltf/bundle';

import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { buildGlb, parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { testStructureSource } from '../support/structuresource';
import { binaryFiles, exportProject } from './fixture';

const digest = (bytes: Uint8Array) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

// Count direct allocations and species-created slices, excluding borrowed BIN views.
const checkTransfer = async (
  expected: Uint8Array,
  run: () => ExportBundle | Promise<ExportBundle>,
) => {
  const original = Uint8Array;
  const slice = original.prototype.slice;
  const allocations = new Set<Uint8Array>();
  const record = (bytes: Uint8Array) => {
    if (bytes.length === expected.length) allocations.add(bytes);
  };
  globalThis.Uint8Array = new Proxy(original, {
    construct(target, args) {
      const bytes: Uint8Array = Reflect.construct(target, args);
      if (!(args[0] instanceof ArrayBuffer)) record(bytes);
      return bytes;
    },
  });
  original.prototype.slice = function (start, end) {
    const bytes = slice.call(this, start, end);
    record(bytes);
    return bytes;
  };
  let bundle: ExportBundle;
  try {
    bundle = await run();
  } finally {
    original.prototype.slice = slice;
    globalThis.Uint8Array = original;
  }
  const model = binaryFiles(bundle)[0]!;
  assert.equal(allocations.size, 1);
  assert.ok(allocations.has(model.data));
  assert.deepEqual(model.data, expected);
  assert.equal(bundle.lineage.files[0]!.sha256, digest(expected));
  assert.equal(bundle.lineage.files[0]!.byteLength, expected.length);
  return bundle;
};

const project = exportProject();
const { document } = validateExportTarget(
  adaptProjectForExport(project.document, { target: 'glb', modelPath: 'wolf' }),
  { profileId: 'gltf.2', errorMessage: 'invalid model' },
);
const capabilities = analyzeProjectAnimationCapabilities(document, document.formatProfile.id);
const compiled = buildGltf(document);
const expected = buildGlb(compiled.document, compiled.binary);
const content = glbBundleContent('wolf', compiled, []);
const assemble = (files: Parameters<typeof createExportBundle>[3]['files']) =>
  createExportBundle(document, project.build, [], { ...content, files }, capabilities);

const owned = content.files[0];
assert.equal('data' in owned, false);
assert.throws(
  () =>
    Reflect.construct(owned.constructor, [
      Symbol(),
      owned.kind,
      owned.path,
      owned.role,
      owned.contentType,
      expected,
    ]),
  /Only encoders/,
);
assert.throws(() => assemble([owned, owned]), /unique/);
assert.throws(() => assemble([Object.assign({}, owned)]), TypeError);
const published = binaryFiles(assemble([owned]))[0]!;
assert.deepEqual(published.data, expected);
assert.throws(() => assemble([owned]), /already been transferred/);
assert.throws(() => owned.digest(), /already been transferred/);

for (const bytes of [
  expected.slice(),
  new Uint8Array(expected.length + 2).subarray(1, -1),
  Buffer.alloc(expected.length + 2).subarray(1, -1),
]) {
  bytes.set(expected);
  const bundle = assemble([{ ...published, data: bytes }]);
  bytes.fill(0);
  assert.deepEqual(binaryFiles(bundle)[0]!.data, expected);
  assert.ok(verifyExportBundleLineage(bundle));
}

const compileKeep = (block: string) => {
  const path = 'keep.ashfox';
  const unit = parseStructureSource(
    `ashfox 1
structure keep {
  size = (6b, 6b, 6b);
  palette { stone = "minecraft:${block}"; }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = stone; }
}`,
    path,
  );
  return compileStructureUnits(
    testStructureCatalog,
    path,
    new Map([[path, unit]]),
    {},
    (_, spec) => spec,
  );
};

const checkLodAtlas = (bundle: ExportBundle, includeLods: boolean) => {
  const { gltf, binChunk } = parseGlbContainer<typeof compiled.document>(
    binaryFiles(bundle)[0]!.data,
  )!;
  const lod = gltf.meshes!.find((mesh) => mesh.name === 'keep_lod1');
  const entry = bundle.lineage.textures.find((texture) => texture.id === 'keep_lod1_atlas_opaque');
  if (!includeLods) {
    assert.equal(lod, undefined);
    assert.equal(entry, undefined);
    return;
  }
  assert.ok(lod && entry);
  const material = gltf.materials![lod.primitives[0]!.material!]!;
  const index = gltf.textures![material.pbrMetallicRoughness.baseColorTexture!.index]!.source;
  assert.equal(entry.embeddedImageIndex, index);
  const image = gltf.images![index]!;
  assert.ok('bufferView' in image);
  const view = gltf.bufferViews![image.bufferView]!;
  const start = view.byteOffset ?? 0;
  assert.equal(entry.embeddedSha256, digest(binChunk.subarray(start, start + view.byteLength)));
  const base = bundle.lineage.textures.find((texture) => texture.id === 'keep_atlas_opaque')!;
  assert.notEqual(entry.embeddedImageIndex, base.embeddedImageIndex);
  assert.notEqual(entry.embeddedSha256, base.embeddedSha256);
};

const run = async () => {
  const large = new Uint8Array(1024 * 1024 + 1);
  large.set(compiled.binary);
  for (const binary of [compiled.binary, large]) {
    const gltf = { ...compiled.document, buffers: [{ byteLength: binary.length }] };
    const bytes = buildGlb(gltf, binary);
    const bundle = await checkTransfer(bytes, () =>
      createGltfBundle(
        document,
        project.build,
        { ...compiled, document: gltf, binary },
        [],
        capabilities,
      ),
    );
    assert.ok(verifyExportBundleLineage(bundle));
  }

  await waitForMeshoptEncoder();
  const bars = compileKeep('iron_bars');
  for (const distinct of [false, true]) {
    const cutout = distinct ? { ...bars, lodLevels: compileKeep('oak_door').lodLevels } : bars;
    const bundle = await exportStructureGltfResolved(cutout, 'keep', testStructureSource('keep'));
    const entries = bundle.lineage.textures;
    assert.deepEqual(
      entries.map((entry) => entry.id),
      distinct ? ['keep_lod1_struct_atlas_cutout', 'struct_atlas_cutout'] : ['struct_atlas_cutout'],
    );
    if (distinct) {
      assert.notEqual(entries[0]!.embeddedImageIndex, entries[1]!.embeddedImageIndex);
      assert.notEqual(entries[0]!.embeddedSha256, entries[1]!.embeddedSha256);
    }
    assert.ok(verifyExportBundleLineage(bundle));
  }
  const base = compileKeep('stone_bricks');
  const shared = await exportStructureGltfResolved(
    { ...base, lodLevels: { ...base.lodLevels!, lod1: base.bakedMesh } },
    'keep',
    testStructureSource('keep'),
  );
  assert.deepEqual(
    shared.lineage.textures.map((entry) => entry.id),
    ['keep_atlas_opaque'],
  );
  assert.ok(verifyExportBundleLineage(shared));
  const structure = { ...base, lodLevels: compileKeep('oak_planks').lodLevels };
  for (const includeLods of [true, false]) {
    const bytes = buildStructureGlbBytes(structure, { includeLods });
    const bundle = await checkTransfer(bytes, () =>
      exportStructureGltfResolved(structure, 'keep', testStructureSource('keep'), { includeLods }),
    );
    checkLodAtlas(bundle, includeLods);
    assert.equal(bundle.lineage.productHash, digest(bytes));
    assert.ok(verifyExportBundleLineage(bundle));
  }
};

const pending = run();
(globalThis as { __ashfoxEngineTestPromises?: Promise<void>[] }).__ashfoxEngineTestPromises?.push(
  pending,
);

for (const mixed of [false, true]) {
  const base = Object.values(project.document.textures)[0]!;
  const clone = (id: string) => ({
    ...base,
    id,
    name: id,
    raster: {
      ...base.raster!,
      canvasDetails: base.raster!.canvasDetails.map((detail, i) => ({
        ...detail,
        id: id + '_detail_' + i,
      })),
    },
    source: { ...base.source, key: id + '.png' },
  });
  const solo = {
    ...clone('a_normal'),
    sampling: base.sampling === 'nearest' ? ('linear' as const) : ('nearest' as const),
  };
  const textures = { z: clone('z'), [base.id]: base, ...(mixed ? { [solo.id]: solo } : {}) };
  const validated = validateExportTarget(
    adaptProjectForExport({ ...project.document, textures }, { target: 'glb', modelPath: 'atlas' }),
    { profileId: 'gltf.2', errorMessage: 'invalid atlas' },
  );
  const glb = buildGltf(validated.document);
  const publish = (imageBindings: typeof glb.imageBindings) =>
    createGltfBundle(
      validated.document,
      project.build,
      { ...glb, imageBindings },
      validated.findings,
      validated.animationCapabilities,
    );
  const atlas = glb.imageBindings.get('z')!;
  assert.equal(atlas.baseColor.imageIndex, glb.imageBindings.get(base.id)!.baseColor.imageIndex);
  const bundle = publish(glb.imageBindings);
  assert.ok(verifyExportBundleLineage(bundle));
  assert.equal(bundle.schemaVersion, 2);
  const parsed = parseGlbContainer<typeof glb.document>(binaryFiles(bundle)[0]!.data)!;
  for (const entry of bundle.lineage.textures) {
    const index = entry.embeddedImageIndex!;
    assert.equal(index, glb.imageBindings.get(entry.id)!.baseColor.imageIndex);
    const image = parsed.gltf.images![index]!;
    assert.ok('bufferView' in image);
    const view = parsed.gltf.bufferViews![image.bufferView]!;
    const start = view.byteOffset ?? 0;
    assert.equal(
      entry.embeddedSha256,
      digest(parsed.binChunk.subarray(start, start + view.byteLength)),
    );
  }
  const bad = new Map(glb.imageBindings);
  bad.delete('z');
  assert.throws(() => publish(bad), /bindings/);
  const wrong = mixed ? glb.imageBindings.get(solo.id)!.baseColor.imageIndex : -1;
  assert.notEqual(wrong, atlas.baseColor.imageIndex);
  bad.set('z', { ...atlas, baseColor: { ...atlas.baseColor, imageIndex: wrong } });
  assert.throws(() => publish(bad), /binding/);
  if (mixed) {
    const reassigned = new Map(glb.imageBindings);
    reassigned.set(solo.id, atlas);
    assert.throws(() => publish(reassigned), /binding/);
    // Both images remain covered, but the sources still resolve to the wrong materials.
    reassigned.set('z', glb.imageBindings.get(solo.id)!);
    assert.throws(() => publish(reassigned), /binding/);
  }
  const image = parsed.gltf.images![atlas.baseColor.imageIndex]!;
  assert.ok('bufferView' in image);
  const offset = parsed.gltf.bufferViews![image.bufferView]!.byteOffset ?? 0;
  parsed.binChunk[offset] = parsed.binChunk[offset]! ^ 1;
  assert.equal(verifyExportBundleLineage(bundle), false);
}
