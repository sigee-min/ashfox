import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

import { validateChunk } from '../support/worldgltf';
import { ARCHIPELAGO_WORLD } from '../support/sealworlds';

import { assertPineScatter } from '../support/worldgltf';
const runTests = async () => {
  assertPineScatter(512);
  const archUnit = parseWorldSource(ARCHIPELAGO_WORLD, 'archipelago.ashfox');
  const archProd = compileTestWorld(archUnit);
  assert.equal(archProd.bridges.length, 6, 'keep all crossings at the tradeway bends');
  const archBundle = buildWorldGltfBundle(archProd);
  assert.equal(archBundle.chunks.length, 16);
  assert.equal(archBundle.canopyGlbBytes, undefined);
  const archChunkRep = await validateChunk(archBundle, archBundle.chunks[0]!);
  assert.equal(archChunkRep.issues.numErrors, 0, JSON.stringify(archChunkRep.issues.messages));
  assert.equal(archChunkRep.issues.numWarnings, 0, JSON.stringify(archChunkRep.issues.messages));
  const archAudit = evaluateWorldAudit(archProd, archBundle);
  assert.equal(archAudit.passed, true, JSON.stringify(archAudit.hardGates));
};

registerTest(runTests());
