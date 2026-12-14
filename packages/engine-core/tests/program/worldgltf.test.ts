import { horizonDrawBudget } from '../../src/audit/world/horizonBudget';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  aoQuadUv1,
  buildTerrainAoLutPng,
} from '../../src/export/targets/gltf/world/worldTerrainAo';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { assertWindingMatchesNormals } from '../support/winding';
import { type Bundle, parseGlbJson, sha256, validateChunk, validator } from '../support/worldgltf';
import { ARCHIPELAGO_WORLD, RIVER_PROBE_WORLD } from '../support/sealworlds';

// Split from the edge-case world checks in worldgltf2.test.ts: validated showcase-scale bundles.
const assertAoAndFeatureGates = (
  frostProd: ReturnType<typeof compileTestWorld>,
  bundle: Bundle,
): void => {
  const lut = buildTerrainAoLutPng().bytes;
  assert.ok(lut.byteLength > 0 && aoQuadUv1(1)[0] > 0.9 && aoQuadUv1(0)[0] < 0.1, 'AO LUT ramp');
  for (const c of bundle.chunks) {
    const doc = parseGlbJson(c.glbBytes) as {
      meshes: {
        primitives: { attributes: Record<string, number>; material?: number }[];
      }[];
      materials: { occlusionTexture?: { texCoord?: number } }[];
      accessors: { count: number }[];
    };
    for (const prim of doc.meshes.flatMap((m) => m.primitives)) {
      if (doc.materials[prim.material ?? -1]?.occlusionTexture?.texCoord !== 1) continue;
      assert.notEqual(prim.attributes.TEXCOORD_1, undefined, `${c.glbPath}: needs TEXCOORD_1`);
      assert.equal(
        doc.accessors[prim.attributes.TEXCOORD_1!]!.count,
        doc.accessors[prim.attributes.POSITION!]!.count,
      );
    }
  }
  const bridge = frostProd.bridges[0]!;
  const bx = Math.floor(bridge.position[0] / 32) * 32;
  const bz = Math.floor(bridge.position[2] / 32) * 32;
  const bridgeChunk = buildVoxelRegionMesh(frostProd, bx, bz, 32, 1);
  assert.ok(bridgeChunk.terrain.positions.length / 12 >= 24);
  assert.equal(bridgeChunk.terrain.uv1!.length, (bridgeChunk.terrain.positions.length / 3) * 2);
  assertWindingMatchesNormals(bridgeChunk.terrain, '3d bridge pure-voxel chunk');
  const cave = frostProd.caves[0]!;
  const caveMesh = buildVoxelRegionMesh(
    frostProd,
    Math.floor(cave.entrance[0]) - 8,
    Math.floor(cave.entrance[2]) - 8,
    16,
    1,
  );
  const hasCaveCeiling = caveMesh.terrain.normals.some((v, idx) => idx % 3 === 1 && v < -0.5);
  assert.ok(hasCaveCeiling, 'carved cave ceiling downward normals present');
};

const runTests = async (): Promise<void> => {
  const frostUnit = parseWorldSource(RIVER_PROBE_WORLD, 'river_probe.ashfox');
  const frostProd = compileTestWorld(frostUnit);
  const frostBundleA = buildWorldGltfBundle(frostProd);
  const frostBundleB = buildWorldGltfBundle(frostProd);

  assert.equal(frostBundleA.chunks.length, 16);
  const horizonBudget = horizonDrawBudget(
    frostProd,
    readWorldManifest(JSON.parse(frostBundleA.manifestJson)),
  );
  assert.equal(horizonBudget, 11, 'terrain plus two draws for each of five manifest water looks');
  assert.equal(
    frostBundleA.horizonDrawCalls,
    10,
    'terrain plus five surface and four cascade draws',
  );
  assert.ok(frostBundleA.horizonDrawCalls <= horizonBudget);
  assert.ok(frostBundleA.canopyGlbBytes && frostBundleA.canopyGlbBytes.byteLength > 0);
  const canopyRep = await validator.validateBytes(frostBundleA.canopyGlbBytes);
  assert.equal(canopyRep.issues.numErrors, 0, JSON.stringify(canopyRep.issues.messages));
  assert.equal(canopyRep.issues.numWarnings, 0, JSON.stringify(canopyRep.issues.messages));
  const manifestObj = JSON.parse(frostBundleA.manifestJson) as {
    edge?: string;
    vista?: { edge: string; azimuth?: number; elevation?: number; zoom?: number };
    textureFiles: string[];
    atmosphere: {
      alpenglow: number;
      mieHalo: number;
      clouds?: unknown;
      valleyMist?: unknown;
    };
  };
  assert.equal(manifestObj.edge, 'landlocked');
  assert.equal(manifestObj.vista, undefined);
  assert.deepEqual(
    manifestObj.textureFiles,
    frostBundleA.textures.map((t) => t.path),
  );
  assert.ok(manifestObj.atmosphere.alpenglow >= 0.8);
  assert.ok(manifestObj.atmosphere.mieHalo >= 0.7);
  assert.ok(manifestObj.atmosphere.valleyMist);
  assert.equal(sha256(frostBundleA.horizonGlbBytes), sha256(frostBundleB.horizonGlbBytes));

  const horizonRep = await validator.validateBytes(frostBundleA.horizonGlbBytes);
  assert.equal(horizonRep.issues.numErrors, 0, JSON.stringify(horizonRep.issues.messages));
  assert.equal(horizonRep.issues.numWarnings, 0, JSON.stringify(horizonRep.issues.messages));

  let instancedChunks = 0;
  for (let i = 0; i < frostBundleA.chunks.length; i += 1) {
    const c = frostBundleA.chunks[i]!;
    const cb = frostBundleB.chunks[i]!;
    assert.equal(sha256(c.glbBytes), sha256(cb.glbBytes));
    assert.equal(sha256(c.heightBinBytes), sha256(cb.heightBinBytes));
    assert.equal(c.metaJson, cb.metaJson);
    const rep = await validateChunk(frostBundleA, c);
    assert.equal(rep.issues.numErrors, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    assert.equal(rep.issues.numWarnings, 0, `${c.glbPath}: ${JSON.stringify(rep.issues.messages)}`);
    if (c.meta.scatterCount > 0 || c.meta.poiCount > 0) instancedChunks += 1;
  }
  assert.ok(instancedChunks >= 1);

  const frostAudit = evaluateWorldAudit(frostProd, frostBundleA);
  assert.equal(frostAudit.passed, true, JSON.stringify(frostAudit.hardGates));
  assertAoAndFeatureGates(frostProd, frostBundleA);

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

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = runTests();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
