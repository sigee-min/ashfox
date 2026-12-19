import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

import { parseGlbJson } from '../support/glb';
import type { GltfMaterial } from '../../src/export/targets/gltf/contract';
import { validateChunk } from '../support/worldgltf';
import { ARCHIPELAGO_WORLD } from '../support/sealworlds';
import {
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_PX,
  standardFloraCellIds,
} from '../../src/project/directory/worldFlora';

import { assertPineScatter } from '../support/worldgltf';
const runTests = async () => {
  assertPineScatter(512);
  assert.equal(FLORA_CELL_PX, 128);
  assert.equal(FLORA_CELL_GUTTER_PX, 16);
  assert.equal(FLORA_ATLAS_PX, 1024);
  assert.equal(standardFloraCellIds().length, 22);
  const archUnit = parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox');
  const archProd = compileTestWorld(archUnit);
  assert.equal(archProd.bridges.length, 6, 'keep all crossings at the tradeway bends');
  const archBundle = buildWorldGltfBundle(archProd);
  assert.equal(archBundle.chunks.length, 16);
  assert.equal(archBundle.canopyGlbBytes, undefined);
  const texPaths = archBundle.textures.map((t) => t.path);
  for (const name of ['flora_base.png', 'flora_normal.png', 'flora_orm.png']) {
    assert.ok(texPaths.includes(`chunks/textures/${name}`), `missing ${name}`);
  }
  const archChunkRep = await validateChunk(archBundle, archBundle.chunks[0]!);
  assert.equal(archChunkRep.issues.numErrors, 0, JSON.stringify(archChunkRep.issues.messages));
  assert.equal(archChunkRep.issues.numWarnings, 0, JSON.stringify(archChunkRep.issues.messages));
  const floraChunk = archBundle.chunks.find((c) => {
    const doc = parseGlbJson(c.glbBytes);
    return doc.meshes?.some((m) => m.extras?.ashfoxRole === 'flora_ground');
  });
  assert.ok(floraChunk, 'expected chunk with ground flora');
  const floraDoc = parseGlbJson(floraChunk.glbBytes);
  const floraMesh = floraDoc.meshes.find((m) => m.extras?.ashfoxRole === 'flora_ground')!;
  const floraPrim = floraMesh.primitives[0]!;
  assert.ok(floraPrim.attributes.POSITION !== undefined, 'flora POSITION');
  assert.ok(floraPrim.attributes.NORMAL !== undefined, 'flora NORMAL');
  assert.ok(floraPrim.attributes.TANGENT !== undefined, 'flora TANGENT');
  assert.ok(floraPrim.attributes.TEXCOORD_0 !== undefined, 'flora TEXCOORD_0');
  assert.ok(floraPrim.attributes.TEXCOORD_1 !== undefined, 'flora wind TEXCOORD_1');
  assert.ok(floraPrim.attributes._LIGHT_ST !== undefined, 'flora baked _LIGHT_ST');
  const floraMat = floraDoc.materials![floraPrim.material!]! as GltfMaterial;
  assert.equal(floraMat.name, 'world_flora_mask');
  assert.equal(floraMat.pbrMetallicRoughness.baseColorTexture?.texCoord, 0);
  assert.equal(floraMat.pbrMetallicRoughness.metallicRoughnessTexture?.texCoord, 0);
  assert.equal(floraMat.normalTexture?.texCoord, 0);
  assert.equal(floraMat.occlusionTexture?.texCoord, 0);
  assert.equal(
    floraMat.normalTexture?.index,
    floraMat.pbrMetallicRoughness.baseColorTexture!.index + 1,
  );
  assert.equal(
    floraMat.pbrMetallicRoughness.metallicRoughnessTexture?.index,
    floraMat.pbrMetallicRoughness.baseColorTexture!.index + 2,
  );
  assert.equal(
    floraMat.occlusionTexture?.index,
    floraMat.pbrMetallicRoughness.baseColorTexture!.index + 2,
  );
  const archAudit = evaluateWorldAudit(archProd, archBundle);
  assert.equal(archAudit.passed, true, JSON.stringify(archAudit.hardGates));
};

registerTest(runTests());
