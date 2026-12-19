import assert from 'node:assert/strict';
import path from 'node:path';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureProduct,
} from '../../src/index';
import { canonicalTextureBytes } from '../../src/export/bundle';
import type { TextureAsset } from '../../src/model';
import { sha256ByteDigest } from '../../src/provenance/digest';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { testStructureSource } from '../support/structuresource';
import { binaryFiles, exportProject } from './fixture';

const relativePosix = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const MULTI_LAYER_SOURCE = `ashfox 1
structure keep {
  size = (6b, 6b, 6b);
  palette { stone = stone_bricks; glass = glass; oak = oak_planks; }
  box { from = (0b, 0b, 0b); to = (5b, 0b, 5b); block = stone; }
  box { from = (0b, 1b, 0b); to = (5b, 4b, 0b); block = stone; }
  box { from = (0b, 1b, 5b); to = (5b, 4b, 5b); block = oak; }
  box { from = (2b, 2b, 0b); to = (3b, 3b, 0b); block = glass; }
}`;

const units = new Map([['keep.ashfox', parseStructureSource(MULTI_LAYER_SOURCE, 'keep.ashfox')]]);
const structure = compileStructureUnits(
  testStructureCatalog,
  'keep.ashfox',
  units,
  {},
  relativePosix,
);
const glbA = buildStructureGlbBytes(structure, { includeLods: true });
const glbB = buildStructureGlbBytes(structure, { includeLods: true });
assert.equal(Buffer.from(glbA).subarray(0, 4).toString('utf8'), 'glTF');
assert.equal(Buffer.compare(glbA, glbB), 0);

registerTest(
  (async () => {
    // Digest validation fails closed before reading geometry.
    const guarded = {
      ...structure,
      get bakedMesh(): StructureProduct['bakedMesh'] {
        throw new Error('Geometry accessed before digest validation');
      },
    };
    for (const closureHash of ['sha256:abc', 'sha256:' + 'A'.repeat(64)]) {
      await assert.rejects(
        exportStructureGltfResolved(guarded, 'keep', {
          ...testStructureSource('keep'),
          closureHash: closureHash as `sha256:${string}`,
        }),
        /Structure closureHash/,
      );
    }

    // Conflicting bucket keys and corrupted contentHash fail closed.
    const { document } = exportProject();
    const base = Object.values(document.textures)[0]!;
    const makeTex = (id: string, bucket: string, background: string): TextureAsset => {
      const asset = {
        ...base,
        id,
        name: bucket,
        raster: { background, backgroundAlpha: 255, canvasDetails: [] },
      };
      const bytes = canonicalTextureBytes(document, asset);
      return {
        ...asset,
        source: {
          bucket,
          key: 'same.png',
          contentType: 'image/png',
          contentHash: sha256ByteDigest(bytes),
          byteLength: bytes.length,
        },
      };
    };
    const exportTextures = (...textures: TextureAsset[]) =>
      exportStructureGltfResolved(
        { ...document, textures: Object.fromEntries(textures.map((t) => [t.id, t])) },
        'bucket',
        testStructureSource('bucket'),
      );
    const red = makeTex(base.id, 'red', '#ff0000');
    const blue = makeTex('blue_atlas', 'blue', '#0000ff');
    assert.ok(binaryFiles(await exportTextures(red, blue)).some((f) => f.role === 'model'));
    await assert.rejects(
      exportTextures(red, { ...blue, source: { ...blue.source, bucket: 'red' } }),
      /Conflicting.*red\/same.png/,
    );
    await assert.rejects(
      exportTextures(red, {
        ...blue,
        source: { ...blue.source, contentHash: red.source.contentHash },
      }),
      { code: 'blob.content_hash_mismatch', assetId: blue.id },
    );
  })(),
);
