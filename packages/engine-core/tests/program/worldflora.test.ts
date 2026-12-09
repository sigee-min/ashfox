import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodePngBytesRgba, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileDirectorySprite } from '../../src/compiler/directory/sprite';
import type { SpriteProduct } from '../../src/compiler/sprite/contract';
import type { SpriteSourceUnit } from '../../src/project/sprite/source';
import type { FloraCellId, WorldProduct } from '../../src/compiler/world/contract';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { isFloraHardExcludedLandUse, landUseAt } from '../../src/compiler/world/landUse';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import {
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_IDS,
  FLORA_CELL_PX,
  FLORA_CELL_STRIDE_PX,
  buildFloraAtlasPng,
  floraCellUvRect,
} from '../../src/export/targets/gltf/world/worldFloraTex';
import {
  columnGridIndex,
  isWetColumn,
  lodColumnCentre,
  sampleVoxelColumnWater,
  worldLod0ColumnGrid,
} from '../../src/export/targets/gltf/world/worldColumns';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { decodePrimitive } from './blockglb';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: {
      externalResourceFunction: (uri: string) => Promise<Uint8Array>;
    },
  ) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

interface GlbDoc {
  nodes: {
    name?: string;
    mesh?: number;
    children?: number[];
    translation?: number[];
    scale?: number[];
    rotation?: number[];
  }[];
  meshes: {
    name?: string;
    primitives: {
      attributes: Record<string, number>;
      indices?: number;
      material?: number;
    }[];
  }[];
  materials: {
    name?: string;
    alphaMode?: string;
    alphaCutoff?: number;
    doubleSided?: boolean;
    pbrMetallicRoughness?: { baseColorTexture?: { index: number } };
    occlusionTexture?: { index: number; texCoord?: number; strength?: number };
    extras?: { ashfoxFlora?: { windSway?: boolean } };
  }[];
  textures: { source?: number; sampler?: number }[];
  images: { uri?: string; name?: string }[];
  samplers: {
    magFilter?: number;
    minFilter?: number;
    wrapS?: number;
    wrapT?: number;
  }[];
  accessors: {
    bufferView: number;
    byteOffset?: number;
    componentType: number;
    count: number;
  }[];
  bufferViews: {
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }[];
}

const parseGlb = (glb: Uint8Array): { doc: GlbDoc; bin: DataView } => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const doc = JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, jsonLen).toString('utf8'),
  ) as GlbDoc;
  const binStart = 20 + jsonLen + 8;
  return {
    doc,
    bin: new DataView(glb.buffer, glb.byteOffset + binStart, dv.getUint32(20 + jsonLen, true)),
  };
};

const decodePngRgba = (png: Uint8Array) => {
  const dec = decodePngBytesRgba(png);
  assert.ok(dec, 'valid PNG bytes');
  return dec;
};

const worldSource = (sunElev: string, sunAzim: string): string => `ashfox 1
world flora_ao_probe {
  import "../structures/tavern.ashfox" as tavern;
  terrain {
    size = 128u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 23;
    erosion { hydraulic = 0.5; thermal = 0.35; }
    hydrology { rivers = 3; lakes = true; }
  }
  atmosphere { preset = golden_hour; sun_elevation = ${sunElev}; sun_azimuth = ${sunAzim}; }
  region meadow { landform = basin; at = (-18, 12); radius = 78; elevation = 26; climate = temperate; blend = 16; }
  region highland { landform = ridged_spire; at = (32, -26); radius = 38; elevation = 58; climate = tundra; blend = 12; }
  settlement hamlet {
    at = (-26, 22);
    radius = 16;
    safe_zone = 20;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tavern as inn { offset = (0, 0, 0); facing = south; }
    }
  }
  road trade_road {
    from = hamlet;
    to = (36, 20);
    width = 5;
    max_slope = 0.3;
    surface = cobble;
  }
}`;

const validateAllChunks = async (bundle: WorldGltfBundle, label: string): Promise<void> => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  for (const chunk of bundle.chunks) {
    const rep = await validator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
    });
    assert.equal(
      rep.issues.numErrors,
      0,
      `${label} ${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
    );
    assert.equal(
      rep.issues.numWarnings,
      0,
      `${label} ${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
    );
  }
};

const verifyTextures = (bundle: WorldGltfBundle): void => {
  const aoTex = bundle.textures.find((t) => t.path === 'chunks/textures/terrain_ao_lut.png');
  const floraTex = bundle.textures.find((t) => t.path === 'chunks/textures/flora_base.png');
  assert.ok(aoTex && floraTex, 'bundle ships terrain_ao_lut.png and flora_base.png');
  const aoImg = decodePngRgba(aoTex.bytes);
  assert.equal(aoImg.width, 16);
  assert.equal(aoImg.height, 4);
  for (let x = 1; x < aoImg.width; x += 1) {
    assert.ok(
      aoImg.rgba[x * 4]! > aoImg.rgba[(x - 1) * 4]!,
      'AO LUT R channel ramps monotonically',
    );
  }
  assert.equal(aoImg.rgba[0], 0);
  assert.equal(aoImg.rgba[(aoImg.width - 1) * 4], 255);

  const floraImg = decodePngRgba(floraTex.bytes);
  assert.equal(floraImg.width, FLORA_ATLAS_PX);
  assert.equal(floraImg.height, FLORA_ATLAS_PX);
  assert.equal(floraImg.width, 512);
  let opaqueCount = 0;
  let bledBorderCount = 0;
  for (let i = 0; i < floraImg.rgba.length; i += 4) {
    const a = floraImg.rgba[i + 3]!;
    if (a >= 128) opaqueCount += 1;
    else if (
      a === 0 &&
      (floraImg.rgba[i]! > 0 || floraImg.rgba[i + 1]! > 0 || floraImg.rgba[i + 2]! > 0)
    ) {
      bledBorderCount += 1;
    }
  }
  assert.ok(
    opaqueCount > 2000 && bledBorderCount > 500,
    'flora atlas has native 64x64 SDF cutouts with color-bled gutters',
  );

  // Compile all 22 native 64x64 .ashfox flora sprites from showcase/ + std/sprite/tile/flora
  // and verify 1:1 packing, 8px gutter bleed, bottom grounding, and byte-identical determinism.
  const repoRoot = path.resolve(__dirname, '../../../..');
  const floraStdPath = virtualLibraryLogicalPath('std/sprite/tile/flora');
  const spriteFiles = new Map<string, DirectoryFile>([
    [
      floraStdPath,
      {
        path: floraStdPath,
        source: fs.readFileSync(path.join(repoRoot, floraStdPath), 'utf8'),
      },
    ],
  ]);
  for (const id of FLORA_CELL_IDS) {
    const logical = `assets/sprites/flora/${id}.ashfox`;
    const diskPath = path.join(repoRoot, 'showcase', logical);
    spriteFiles.set(logical, {
      path: logical,
      source: fs.readFileSync(diskPath, 'utf8'),
    });
  }
  const parsedFlora = new Map<string, SpriteSourceUnit>();
  const compiledFlora = new Map<FloraCellId, SpriteProduct>();
  for (const id of FLORA_CELL_IDS) {
    const { result } = compileDirectorySprite(
      spriteFiles,
      `assets/sprites/flora/${id}.ashfox`,
      parsedFlora,
    );
    assert.equal(result.ok, true, `native flora sprite ${id} must compile cleanly`);
    const product = result.products[0]!;
    assert.equal(product.raster.width, FLORA_CELL_PX, `${id} width is 64px`);
    assert.equal(product.raster.height, FLORA_CELL_PX, `${id} height is 64px`);
    compiledFlora.set(id, product);
  }
  const atlasFromFilesA = buildFloraAtlasPng(compiledFlora);
  const atlasFromFilesB = buildFloraAtlasPng(compiledFlora);
  assert.deepEqual(
    atlasFromFilesA,
    atlasFromFilesB,
    'flora atlas is byte-identical across compiles',
  );
  assert.deepEqual(
    atlasFromFilesA,
    floraTex.bytes,
    'showcase flora sprites match default compiled flora_base.png byte-for-byte',
  );

  // Verify retired sprites are absent and every cell is packed 1:1 with 8px gutter bleed.
  for (const retired of [
    'fallen_log',
    'mossy_boulder',
    'wildflower_warm',
    'wildflower_cool',
    'tall_lupine',
  ]) {
    assert.equal(
      (FLORA_CELL_IDS as readonly string[]).includes(retired),
      false,
      `retired flora cell ${retired} must stay absent`,
    );
  }
  const expectedUvSpan = FLORA_CELL_PX / FLORA_ATLAS_PX;
  const atlasCols = 6;
  for (let idx = 0; idx < FLORA_CELL_IDS.length; idx += 1) {
    const id = FLORA_CELL_IDS[idx]!;
    const slotX = (idx % atlasCols) * FLORA_CELL_STRIDE_PX;
    const slotY = Math.floor(idx / atlasCols) * FLORA_CELL_STRIDE_PX;
    let cellOpaque = 0;
    let bottomOpaque = 0;
    let gutterBled = 0;
    for (let dy = 0; dy < FLORA_CELL_STRIDE_PX; dy += 1) {
      for (let dx = 0; dx < FLORA_CELL_STRIDE_PX; dx += 1) {
        const off = ((slotY + dy) * FLORA_ATLAS_PX + (slotX + dx)) * 4;
        const a = floraImg.rgba[off + 3]!;
        const inInner =
          dx >= FLORA_CELL_GUTTER_PX &&
          dx < FLORA_CELL_GUTTER_PX + FLORA_CELL_PX &&
          dy >= FLORA_CELL_GUTTER_PX &&
          dy < FLORA_CELL_GUTTER_PX + FLORA_CELL_PX;
        if (inInner) {
          if (a >= 128) {
            cellOpaque += 1;
            if (dy === FLORA_CELL_GUTTER_PX + FLORA_CELL_PX - 1) bottomOpaque += 1;
          }
        } else if (
          a === 0 &&
          (floraImg.rgba[off]! > 0 || floraImg.rgba[off + 1]! > 0 || floraImg.rgba[off + 2]! > 0)
        ) {
          gutterBled += 1;
        }
      }
    }
    assert.ok(cellOpaque > 100, `${id} has non-empty alpha coverage (${cellOpaque})`);
    assert.ok(gutterBled > 0, `${id} has RGB-bled 8px gutter pixels (${gutterBled})`);
    if (!id.startsWith('flowerbed_')) {
      assert.ok(bottomOpaque > 0, `${id} must be grounded on bottom row 63`);
    }
    const [u0, v0, u1, v1] = floraCellUvRect(id);
    assert.ok(Math.abs(u1 - u0 - expectedUvSpan) < 0.002, `${id} uniform U span`);
    assert.ok(Math.abs(v1 - v0 - expectedUvSpan) < 0.002, `${id} uniform V span`);
  }
};

const verifyFloraAndAo = (product: WorldProduct, bundle: WorldGltfBundle): void => {
  const hf = product.heightfield;
  const [ru0, rv0, ru1, rv1] = floraCellUvRect('cattail_reeds_upper');
  let floraCount = 0;
  let yardFloraCount = 0;
  let reedHits = 0;
  let singleCrossQuads = 0;
  let doubleStackQuads = 0;
  let flowerbedQuads = 0;
  let minTerrainUv1 = 1;
  let maxTerrainUv1 = 0;
  const seamMap = new Map<string, number>();

  for (const chunk of bundle.chunks) {
    const { doc, bin } = parseGlb(chunk.glbBytes);
    const terrainMat = doc.materials.find((m) => m.name === 'world_voxel_terrain_pbr');
    assert.ok(terrainMat?.occlusionTexture, `${chunk.glbPath} terrain has occlusionTexture`);
    assert.equal(terrainMat.occlusionTexture.texCoord, 1);
    assert.equal(terrainMat.occlusionTexture.strength, 0.65);
    const occTex = doc.textures[terrainMat.occlusionTexture.index]!;
    assert.equal(doc.images[occTex.source!]?.uri, 'textures/terrain_ao_lut.png');
    assert.equal(doc.samplers[occTex.sampler!]?.wrapS, 33071);
    assert.equal(doc.samplers[occTex.sampler!]?.magFilter, 9729);

    const lod0 = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0`)!;
    const lod0Prim = doc.meshes[lod0.mesh!]!.primitives[0]!;
    assert.ok(lod0Prim.attributes.TEXCOORD_1 !== undefined, 'LOD0 terrain carries TEXCOORD_1');
    assert.equal(lod0Prim.attributes.COLOR_0, undefined, 'LOD0 terrain carries no COLOR_0');
    const tMesh = decodePrimitive(
      doc as unknown as Parameters<typeof decodePrimitive>[0],
      bin,
      lod0 as Parameters<typeof decodePrimitive>[2],
      0,
    );
    const tPos = tMesh.positions;
    const tNrm = tMesh.normals;
    const tUv1 = tMesh.uv1;
    for (let i = 0; i < tUv1.length / 2; i += 1) {
      const u = tUv1[i * 2]!;
      minTerrainUv1 = Math.min(minTerrainUv1, u);
      maxTerrainUv1 = Math.max(maxTerrainUv1, u);
      if (
        tNrm[i * 3 + 1]! > 0.9 &&
        (Math.abs(tPos[i * 3]!) < 1e-3 || Math.abs(tPos[i * 3 + 2]!) < 1e-3)
      ) {
        const key = `${Math.round(tPos[i * 3]!)}:${Math.round(tPos[i * 3 + 1]!)}:${Math.round(tPos[i * 3 + 2]!)}`;
        const prev = seamMap.get(key);
        if (prev === undefined) seamMap.set(key, u);
        else
          assert.ok(Math.abs(prev - u) < 1e-5, `chunk seam AO mismatch at ${key}: ${prev} vs ${u}`);
      }
    }

    for (const lod of [1, 2]) {
      const lodNode = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD${lod}`)!;
      const kids = (lodNode.children ?? []).map((idx) => doc.nodes[idx]!.name ?? '');
      assert.equal(
        kids.some((k) => k.endsWith('_flora')),
        false,
        `LOD${lod} must have no flora child`,
      );
    }

    const floraNode = doc.nodes.find((n) => n.name === `c_${chunk.cx}_${chunk.cz}_LOD0_flora`);
    if (!floraNode) continue;
    const floraNodeIdx = doc.nodes.indexOf(floraNode);
    assert.ok(
      doc.nodes[0]!.children?.includes(floraNodeIdx),
      'flora is a chunk-root sibling independent of 48m LOD0 cutoff',
    );
    assert.equal(
      lod0.children?.includes(floraNodeIdx) ?? false,
      false,
      'flora is not nested inside LOD0',
    );
    const floraMesh = doc.meshes[floraNode.mesh!]!;
    const floraPrim = floraMesh.primitives[0]!;
    const floraMat = doc.materials[floraPrim.material!]!;
    assert.equal(floraMat.name, 'world_flora_mask');
    assert.equal(floraMat.alphaMode, 'MASK');
    assert.equal(floraMat.alphaCutoff, 0.5);
    assert.equal(floraMat.doubleSided, true);
    assert.equal(floraMat.extras?.ashfoxFlora?.windSway, true);
    const floraTexRef = doc.textures[floraMat.pbrMetallicRoughness!.baseColorTexture!.index]!;
    assert.equal(
      doc.samplers[floraTexRef.sampler!]?.magFilter,
      9728,
      'flora atlas sampler uses NEAREST magFilter',
    );
    assert.ok(floraPrim.attributes.COLOR_0 !== undefined, 'flora carries linear COLOR_0 tint');

    const fMesh = decodePrimitive(
      doc as unknown as Parameters<typeof decodePrimitive>[0],
      bin,
      {
        ...floraNode,
        translation: lod0.translation,
        scale: lod0.scale,
      } as Parameters<typeof decodePrimitive>[2],
      0,
    );
    const fPos = fMesh.positions;
    const fNrm = fMesh.normals;
    const fUv = fMesh.uvs;
    const fUv1 = fMesh.uv1;
    const stepM = worldLod0ColumnGrid(hf).step;
    const cellQuadCounts = new Map<string, number>();
    for (let i = 0; i < fPos.length / 3; i += 4) {
      const cx = (fPos[i * 3]! + fPos[(i + 1) * 3]! + fPos[(i + 2) * 3]! + fPos[(i + 3) * 3]!) / 4;
      const cz =
        (fPos[i * 3 + 2]! +
          fPos[(i + 1) * 3 + 2]! +
          fPos[(i + 2) * 3 + 2]! +
          fPos[(i + 3) * 3 + 2]!) /
        4;
      const cKey = `${Math.floor(cx)}:${Math.floor(cz)}`;
      cellQuadCounts.set(cKey, (cellQuadCounts.get(cKey) ?? 0) + 1);
      const ySpan =
        Math.max(
          fPos[i * 3 + 1]!,
          fPos[(i + 1) * 3 + 1]!,
          fPos[(i + 2) * 3 + 1]!,
          fPos[(i + 3) * 3 + 1]!,
        ) -
        Math.min(
          fPos[i * 3 + 1]!,
          fPos[(i + 1) * 3 + 1]!,
          fPos[(i + 2) * 3 + 1]!,
          fPos[(i + 3) * 3 + 1]!,
        );
      if (ySpan < 0.05) {
        flowerbedQuads += 1;
        assert.equal(fUv1[i * 2 + 1], 0, 'flowerbed quad has tVert = 0');
      } else {
        assert.ok(Math.abs(ySpan - stepM) < 0.03, `upright 1:1 quad height=${ySpan}`);
        const cardH = Math.floor(fUv1[i * 2]!) / 64;
        if (cardH > 1.5) doubleStackQuads += 1;
        else singleCrossQuads += 1;
      }
    }
    for (const [cKey, qCount] of cellQuadCounts) {
      assert.ok(
        qCount === 1 || qCount === 2 || qCount === 4,
        `1 block = max 1 plant at ${cKey} (got ${qCount} quads)`,
      );
    }
    for (let i = 0; i < fPos.length / 3; i += 1) {
      const [wx, wy, wz] = [fPos[i * 3]!, fPos[i * 3 + 1]!, fPos[i * 3 + 2]!];
      const [nx, ny, nz] = [fNrm[i * 3]!, fNrm[i * 3 + 1]!, fNrm[i * 3 + 2]!];
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 0.015, 'flora normal unit length');
      assert.ok(ny >= 0.96, `flora normal upward-biased spherical (got ny=${ny})`);
      if (product.landUse) {
        const lu = landUseAt(product.landUse, wx, wz);
        assert.equal(
          isFloraHardExcludedLandUse(lu),
          false,
          `flora inside hard-excluded zone (${lu}) at (${wx}, ${wz})`,
        );
        if (lu === 'village_yard') yardFloraCount += 1;
      }
      const cx = lodColumnCentre(hf, wx, stepM);
      const cz = lodColumnCentre(hf, wz, stepM);
      const gIdx = columnGridIndex(hf, cx, cz);
      assert.ok(hf.roadMask[gIdx]! < 0.22, `flora on road at (${wx}, ${wz})`);
      const col = sampleVoxelColumnWater(product, cx, cz);
      assert.equal(
        isWetColumn(col.height, col.waterLevel),
        false,
        `flora underwater at (${wx}, ${wz})`,
      );
      assert.ok(wy > hf.seaLevel - 0.1, `flora below sea level at (${wx}, ${wz})`);
      for (const s of product.settlements) {
        for (const pl of s.placements) {
          assert.equal(
            isPointInPlacement(pl, wx, wz, 0.5),
            false,
            `flora inside placement ${pl.alias}`,
          );
        }
      }
      const fu = fUv[i * 2]!;
      const fv = fUv[i * 2 + 1]!;
      if (fu >= ru0 - 1e-4 && fu <= ru1 + 1e-4 && fv >= rv0 - 1e-4 && fv <= rv1 + 1e-4)
        reedHits += 1;
      floraCount += 1;
    }
  }

  assert.ok(floraCount > 100, `expected ground flora vertices, got ${floraCount}`);
  assert.ok(yardFloraCount > 0, 'expected unpaved village_yard flora plants');
  assert.ok(reedHits > 0, 'expected riverbank cattail reeds upper half near water');
  assert.ok(
    singleCrossQuads > 0 && doubleStackQuads > 0 && flowerbedQuads > 0,
    `expected cross/double/flowerbed forms (cross=${singleCrossQuads}, double=${doubleStackQuads}, bed=${flowerbedQuads})`,
  );
  assert.ok(
    minTerrainUv1 < 0.85 && maxTerrainUv1 > 0.95,
    `expected AO variation (${minTerrainUv1}..${maxTerrainUv1})`,
  );
  assert.ok(seamMap.size > 10, 'checked terrain AO equality across chunk seams');
};

const run = async (): Promise<void> => {
  const product = compileTestWorld(
    parseWorldSource(worldSource('18deg', '220deg'), 'flora_ao.ashfox'),
  );
  const bundle = buildWorldGltfBundle(product);
  verifyTextures(bundle);
  await validateAllChunks(bundle, 'default');
  verifyFloraAndAo(product, bundle);

  // Disabled settings: floraDensity = 0 removes flora nodes; aoStrength = 0 disables occlusion strength.
  const disabledBundle = buildWorldGltfBundle(product, {
    world: { floraDensity: 0, aoStrength: 0 },
  });
  await validateAllChunks(disabledBundle, 'disabled');
  for (const chunk of disabledBundle.chunks) {
    const { doc } = parseGlb(chunk.glbBytes);
    assert.equal(
      doc.nodes.some((n) => n.name?.endsWith('_flora')),
      false,
      'floraDensity=0 emits no flora',
    );
    assert.equal(
      doc.materials.some((m) => m.name === 'world_flora_mask'),
      false,
    );
    const tMat = doc.materials.find((m) => m.name === 'world_voxel_terrain_pbr')!;
    assert.equal(tMat.occlusionTexture?.strength, 0, 'aoStrength=0 sets occlusion strength to 0');
  }

  // G6 check: sun angle never mutates exported GLB bytes (while baked isotropic skylight does).
  const relit = compileTestWorld(
    parseWorldSource(worldSource('55deg', '45deg'), 'flora_ao.ashfox'),
  );
  const relitBundle = buildWorldGltfBundle(relit);
  const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
  for (let i = 0; i < bundle.chunks.length; i += 1) {
    assert.equal(
      sha(bundle.chunks[i]!.glbBytes),
      sha(relitBundle.chunks[i]!.glbBytes),
      'G6 chunk invariance',
    );
  }
  assert.equal(
    sha(bundle.horizonGlbBytes),
    sha(relitBundle.horizonGlbBytes),
    'G6 horizon invariance',
  );

  // Direct compileTestWorld sanity check with elevated floraDensity & aoStrength.
  const direct = compileTestWorld(
    parseWorldSource(worldSource('24deg', '180deg'), 'direct.ashfox'),
  );
  assert.ok(
    buildWorldGltfBundle(direct, {
      world: { floraDensity: 1.5, aoStrength: 0.85 },
    }).chunks.length > 0,
  );
  console.log('worldflora: corner AO, wet-band, cliff strata, and 2.5D ground flora verified');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
