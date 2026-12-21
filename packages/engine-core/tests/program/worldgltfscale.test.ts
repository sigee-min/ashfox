import { registerTest } from '../support/pending';
import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { bindHorizonTiles } from '../../../library/sdk/three/core/worldQuery';
import * as THREE from 'three';
import { quickWorld } from '../support/worldqa';
import { parseGlb, decodePrimitive } from '../support/glb';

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

  // #3397: stable chunk-plane ownership (positive/negative boundaries, skirts, tucked water)
  // across load/evict/re-entry, plus grounded occupied horizon cells (no floating thin crowns or filled bounds).
  const sc = 2048;
  const q = (v: number) => Math.round((v / sc) * 32767);
  const mkTri = (x: number, nx: number, dx = 0) => ({
    p: [x, 16, 40, x + dx, 16, 48, x, 40, 48].map(q),
    n: [nx, 0, 0, nx, 0, 0, nx, 0, 0],
  });
  const mkMesh = (name: string, tris: ReturnType<typeof mkTri>[], water = false) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute(
      'position',
      new THREE.BufferAttribute(new Int16Array(tris.flatMap((t) => t.p)), 3, true),
    );
    g.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute(
        tris.flatMap((t) => t.n),
        3,
      ),
    );
    g.setIndex(tris.flatMap((_, i) => [i * 3, i * 3 + 1, i * 3 + 2]));
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    m.name = name;
    m.scale.set(sc, sc, sc);
    if (water) m.userData.ashfoxRole = 'water';
    return m;
  };
  const hRoot = new THREE.Group();
  const hTerrain = mkMesh('t', [
    mkTri(64, 1),
    mkTri(64, -1),
    mkTri(-64, 1),
    mkTri(-64, -1),
    mkTri(128, -1),
    mkTri(-128, 1),
  ]);
  const hWater = mkMesh(
    'w',
    [{ p: [60, 0, 40, 64.25, 0, 44, 60, 0, 48].map(q), n: [0, 1, 0, 0, 1, 0, 0, 1, 0] }],
    true,
  );
  hRoot.add(hTerrain, hWater);
  const tiles = bindHorizonTiles(hRoot, { size: 256, chunkSize: 64 });
  tiles.refresh(new Set(['2_2', '1_2']));
  assert.deepEqual([hTerrain.geometry.drawRange.count, hWater.geometry.drawRange.count], [12, 0]);
  tiles.refresh(new Set());
  assert.deepEqual([hTerrain.geometry.drawRange.count, hWater.geometry.drawRange.count], [18, 3]);
  tiles.refresh(new Set(['2_2', '1_2']));
  assert.deepEqual([hTerrain.geometry.drawRange.count, hWater.geometry.drawRange.count], [12, 0]);
  tiles.dispose();

  const hThin = quickWorld(
    'thin_crown',
    `import "../structures/trees/norway_spruce.ashfox" as norway_spruce;
  import "../structures/trees/blossom_maple.ashfox" as blossom_maple;
  import "../structures/timber_house.ashfox" as tower;
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 7; }
  region flat { landform = continent; at = (0, 0); radius = 90; elevation = 16; climate = temperate; blend = 0; }
  settlement cape { at = (54, 44); radius = 10; safe_zone = 10; plan = main_street; dressing = low; infill = false; buildings { use tower : tower { offset = (0, 0); facing = west; } } }
  poi lone_tree { asset = norway_spruce; at = (8.5, 8.5); }`,
  );
  const thinGlb = parseGlb(buildWorldHorizonGlb(hThin));
  const thinNode = thinGlb.doc.nodes.find(
    (n) =>
      n.name === 'thin_crown_horizon_mesh' ||
      (n.name === 'thin_crown_horizon' && n.mesh !== undefined),
  )!;
  const thinPos = decodePrimitive(thinGlb.doc, thinGlb.bin, thinNode, 0).positions;
  let thinMaxY = -Infinity;
  for (let i = 0; i < thinPos.length; i += 3) {
    if (Math.abs(thinPos[i]! - 8.5) < 12 && Math.abs(thinPos[i + 2]! - 8.5) < 12)
      thinMaxY = Math.max(thinMaxY, thinPos[i + 1]!);
    assert.ok(
      !(
        thinPos[i]! > 56.5 &&
        thinPos[i + 1]! > 16.5 &&
        thinPos[i + 2]! > 36 &&
        thinPos[i + 2]! < 52
      ),
      'spillover slab at x>56',
    );
  }
  // Terrain ends at y=16 (step=8); only the grounded lower cell (y<=24) may appear, never a floating top cube.
  assert.ok(thinMaxY <= 24.5, `thin spruce stamped floating crown at y=${thinMaxY}`);
};

registerTest(runTests());
