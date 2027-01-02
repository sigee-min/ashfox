import assert from 'node:assert/strict';
import { externalModel } from '../../src/export/targets/gltf/world/regional/maps';
import { VALID_ASSET_SOURCE } from '../program/asset/fixture';
import { exportModelProductToGlb } from '../project/harness';
import { compileActors } from '../support/actors';
import { glbDecoderReady, parseGlb, readAccessor } from '../support/glb';
import { registerTest } from '../support/pending';
import { workspace } from '../support/regionalbuild';

// A map with a side of no whole block is stored at the next one, its UVs on the same texels.
const verifyBlockMaps = async (): Promise<void> => {
  await glbDecoderReady;
  const source = VALID_ASSET_SOURCE.replace('atlas = (16px, 8px)', 'atlas = (19px, 9px)');
  const product = compileActors({ wolf: source })[0]!;
  const exportOptions = { includeLods: false };
  const { bytes } = await exportModelProductToGlb(product, { exportOptions });
  const out = await externalModel(bytes);
  assert.deepEqual([out.images[0]!.width, out.images[0]!.height], [20, 12]);
  const [before, after] = [bytes, out.glb].map((glb) => {
    const { doc, bin } = parseGlb(glb);
    return readAccessor(doc, bin, doc.meshes![0]!.primitives[0]!.attributes.TEXCOORD_0!);
  });
  for (const [i, uv] of before!.entries())
    assert.ok(Math.abs(after![i]! * (i % 2 ? 12 : 20) - uv * (i % 2 ? 9 : 19)) < 0.01);
};

registerTest(workspace('inputs').then(verifyBlockMaps));
