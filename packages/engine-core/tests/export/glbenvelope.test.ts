import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
} from '../../src';
import {
  assertExportBundleMatchesPreset,
  exportTargetDescriptorForPreset,
} from '../../src/export/compatibility/target';
import { parseGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { testStructureSource } from '../support/structuresource';

const run = async (): Promise<void> => {
  const source = testStructureSource('pillar');
  const unit = parseStructureSource(
    `ashfox 1 structure pillar {
      size = (3b, 3b, 3b);
      palette { stone = "minecraft:stone"; }
      set { at = (1b, 0b, 1b); block = stone; }
    }`,
    source.path,
  );
  const product = compileStructureUnits(
    testStructureCatalog,
    source.path,
    new Map([[source.path, unit]]),
    {},
    () => {
      throw new Error('Unexpected import');
    },
  );
  const descriptor = exportTargetDescriptorForPreset('glb');
  const { artifact } = descriptor;
  const modelPath = 'build/Pillar.v1';
  const path = modelPath + artifact.primarySuffix;
  for (const input of [product.document, product]) {
    const bundle = await exportStructureGltfResolved(input, modelPath, source);
    assert.equal(bundle.target, descriptor.target);
    assert.equal(bundle.rootPath, artifact.rootPath);
    assert.deepEqual(bundle.entrypoints, [path]);
    const primary = bundle.files.filter((file) => file.role === artifact.primaryRole);
    assert.equal(primary.length, 1);
    const file = primary[0]!;
    assert.equal(file.path, path);
    assert.equal(file.kind, artifact.primaryKind);
    assert.equal(file.contentType, artifact.primaryContentType);
    assert.ok(parseGlbContainer(file.data));
    assert.throws(
      () =>
        assertExportBundleMatchesPreset('glb', {
          ...bundle,
          files: [...bundle.files, file],
        }),
      /exportBundle.files/,
    );
  }
};

const pending = run();
globalThis.__ashfoxEngineTestPromises?.push(pending);
