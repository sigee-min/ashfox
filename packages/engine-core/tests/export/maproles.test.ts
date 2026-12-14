import assert from 'node:assert/strict';
import { analyzeProjectAnimationCapabilities } from '../../src/animation/capability/project';
import { adaptProjectForExport } from '../../src/export/adapter';
import { createTextureCopy } from '../../src/export/minecraft';
import { createExportBundle, verifyExportBundleLineage } from '../../src/export/pipeline/bundle';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { createGltfBundle } from '../../src/export/targets/gltf/bundle';

import { buildGltf } from '../../src/export/targets/gltf/gltfDocument';
import { parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { exportMinecraftJavaBlock } from '../../src/export/targets/javaBlock/exporter';
import { publishReadonly } from '../../src/readonlyBuffer';
import { binaryFiles, exportProject } from './fixture';

const project = exportProject();
const base = Object.values(project.document.textures)[0]!;
const pbr = {
  roughness: 1,
  metallic: 0,
  normal: { width: 1, height: 1, rgba: publishReadonly(new Uint8Array([128, 128, 255, 255])) },
  metallicRoughness: {
    width: 1,
    height: 1,
    rgba: publishReadonly(new Uint8Array([255, 255, 0, 255])),
  },
};

for (const name of ['stone_normal', 'stone_mr']) {
  for (const maps of [false, true]) {
    const { pbr: _pbr, ...plain } = base;
    const texture = { ...plain, name, ...(maps ? { pbr } : {}) };
    const source = { ...project.document, textures: { [texture.id]: texture } };
    const java = adaptProjectForExport(source, {
      target: 'java_block',
      namespace: 'demo',
      modelPath: name,
    });
    const pack = exportMinecraftJavaBlock(java, project.build);
    const path = `assets/demo/textures/block/ashfox/${name}.png`;
    assert.equal(pack.lineage.textures[0]!.path, path);
    assert.ok(verifyExportBundleLineage(pack));
    binaryFiles(pack)[0]!.data[0] ^= 1;
    assert.equal(verifyExportBundleLineage(pack), false);

    const validation = validateExportTarget(
      adaptProjectForExport(source, { target: 'glb', modelPath: name }),
      { profileId: 'gltf.2', errorMessage: 'invalid texture fixture' },
    );
    const glb = buildGltf(validation.document);
    const publish = (compiled: typeof glb) =>
      createGltfBundle(
        validation.document,
        project.build,
        compiled,
        validation.findings,
        validation.animationCapabilities,
      );
    const bundle = publish(glb);
    const { gltf } = parseGlbContainer<typeof glb.document>(binaryFiles(bundle)[0]!.data)!;
    const slots = glb.imageBindings.get(texture.id)!;
    assert.equal(gltf.images!.length, maps ? 3 : 1);
    assert.equal(gltf.images![slots.baseColor.imageIndex]!.name, name);
    assert.equal(bundle.lineage.textures.length, 1);
    assert.equal(bundle.lineage.textures[0]!.embeddedImageIndex, slots.baseColor.imageIndex);
    assert.equal(bundle.lineage.textures[0]!.embeddedSha256, texture.source.contentHash);
    assert.ok(verifyExportBundleLineage(bundle));
    if (!maps) continue;
    assert.ok(slots.normal && slots.metallicRoughness);
    const swapped = { ...slots, normal: slots.metallicRoughness, metallicRoughness: slots.normal };
    assert.throws(
      () => publish({ ...glb, imageBindings: new Map([[texture.id, swapped]]) }),
      /binding/,
    );
    const material = glb.document.materials![glb.materialByTextureId.get(texture.id)!]!;
    material.pbrMetallicRoughness.baseColorTexture!.index = slots.normal.textureIndex;
    assert.throws(() => publish(glb), /binding/);
  }
}

const scene = project.document.scene;
const cube = Object.values(scene.nodes).find((node) => node.kind === 'cube')!;
const plane = {
  id: 'plane',
  name: 'plane',
  kind: 'plane' as const,
  parentId: cube.parentId,
  visible: true,
  transform: cube.transform,
  sidedness: 'double' as const,
  size: [4, 4] as const,
  basis: { normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0], orientation: 'normal' } as const,
  coverageId: 'plane',
  faces: { front: cube.faces.north, back: cube.faces.south },
};
const mixed = validateExportTarget(
  adaptProjectForExport(
    {
      ...project.document,
      scene: { ...scene, nodes: { ...scene.nodes, plane } },
      textures: { [base.id]: { ...base, renderSides: 'double', pbr } },
    },
    { target: 'glb', modelPath: 'mixed' },
  ),
  { profileId: 'gltf.2', errorMessage: 'invalid mixed fixture' },
);
const shared = buildGltf(mixed.document);
const publishMixed = () =>
  createGltfBundle(
    mixed.document,
    project.build,
    shared,
    mixed.findings,
    mixed.animationCapabilities,
  );
const valid = publishMixed();
assert.ok(verifyExportBundleLineage(valid));
assert.equal(valid.lineage.textures.length, 1);
assert.equal(shared.document.materials!.length, 2);
const [primary, front] = shared.document.materials!;
assert.equal(primary!.doubleSided, true);
assert.equal(front!.doubleSided ?? false, false);
const slots = shared.imageBindings.get(base.id)!;
assert.ok(slots.normal && slots.metallicRoughness);
for (const material of shared.document.materials!) {
  assert.equal(material.pbrMetallicRoughness.baseColorTexture!.index, slots.baseColor.textureIndex);
  assert.equal(material.normalTexture!.index, slots.normal.textureIndex);
  assert.equal(
    material.pbrMetallicRoughness.metallicRoughnessTexture!.index,
    slots.metallicRoughness.textureIndex,
  );
}
front!.normalTexture!.index = slots.metallicRoughness.textureIndex;
front!.pbrMetallicRoughness.metallicRoughnessTexture!.index = slots.normal.textureIndex;
assert.throws(publishMixed, /binding/);

// Identical bytes must still be associated with the right resource, regardless of file order.
const second = { ...base, id: 'zz_mr' };
const document = adaptProjectForExport(
  { ...project.document, textures: { [base.id]: base, [second.id]: second } },
  { target: 'java_block', namespace: 'demo', modelPath: 'stone_normal' },
);
const copies = [second, base].map(({ id }) => {
  const copy = createTextureCopy(document, { ...document.textures[id]!, raster: undefined });
  assert.equal(copy.kind, 'blob-copy');
  return copy;
});
const assemble = (files: Parameters<typeof createExportBundle>[3]['files']) =>
  createExportBundle(
    document,
    project.build,
    [],
    {
      target: { id: document.formatProfile.id, version: 'test' },
      rootPath: 'test',
      entrypoints: [],
      files,
    },
    analyzeProjectAnimationCapabilities(document, document.formatProfile.id),
  );
const bundle = assemble(copies);
assert.ok(verifyExportBundleLineage(bundle));
assert.deepEqual(
  bundle.lineage.textures.map((t) => t.path),
  copies.map((f) => f.path).reverse(),
);
const [a, b] = copies;
assert.throws(() => assemble([a!]), /Incomplete/);
assert.throws(
  () =>
    assemble([
      { ...a!, path: b!.path },
      { ...b!, path: a!.path },
    ]),
  /binding/,
);
assert.throws(() => assemble([{ ...a!, textureBinding: b!.textureBinding }, b!]), /binding/);
const wrongRole = { ...a!, textureBinding: { ...a!.textureBinding } };
Object.assign(wrongRole.textureBinding, { mapRole: 'normal' });
assert.throws(() => assemble([wrongRole, b!]), /role/);
