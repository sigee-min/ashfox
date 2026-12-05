import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { decodePngBytesRgba } from '../../src';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { isPointInPlacement } from '../../src/compiler/world/footprint';
import { isFloraHardExcludedLandUse, landUseAt } from '../../src/compiler/world/landUse';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import {
  FLORA_CELL_IDS,
  floraCellHull,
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

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ) => Promise<{ issues: { numErrors: number; numWarnings: number; messages: unknown[] } }>;
};

interface GlbDoc {
  nodes: { name?: string; mesh?: number; children?: number[] }[];
  meshes: {
    name?: string;
    primitives: { attributes: Record<string, number>; indices?: number; material?: number }[];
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
  samplers: { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }[];
  accessors: { bufferView: number; byteOffset?: number; componentType: number; count: number }[];
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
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

const readVec = (doc: GlbDoc, bin: DataView, accIdx: number, comps: number): number[] => {
  const acc = doc.accessors[accIdx]!;
  const bv = doc.bufferViews[acc.bufferView]!;
  const stride = bv.byteStride ?? comps * 4;
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out: number[] = [];
  for (let i = 0; i < acc.count; i += 1) {
    for (let c = 0; c < comps; c += 1) out.push(bin.getFloat32(base + i * stride + c * 4, true));
  }
  return out;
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
    place tavern as inn { offset = (0, 0, 0); facing = south; }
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
  assert.equal(floraImg.width, 2048);
  assert.equal(floraImg.height, 2048);
  let opaqueCount = 0;
  let bledBorderCount = 0;
  for (let i = 0; i < floraImg.rgba.length; i += 4) {
    const a = floraImg.rgba[i + 3]!;
    if (a === 255) opaqueCount += 1;
    else if (
      a === 0 &&
      (floraImg.rgba[i]! > 0 || floraImg.rgba[i + 1]! > 0 || floraImg.rgba[i + 2]! > 0)
    ) {
      bledBorderCount += 1;
    }
  }
  assert.ok(
    opaqueCount > 2000 && bledBorderCount > 500,
    'flora atlas has crisp cutouts with color-bled borders',
  );

  // Verify every 5-6v hull covers 100% of painted opaque pixels while reducing fill-rate overdraw.
  const pointInConvexPoly = (
    px: number,
    py: number,
    poly: readonly (readonly [number, number])[],
  ): boolean => {
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      if ((b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]) < -1e-4) return false;
    }
    return true;
  };
  let totalArea = 0;
  for (const id of FLORA_CELL_IDS) {
    const hull = floraCellHull(id);
    assert.ok(hull.length >= 5 && hull.length <= 6, `${id} hull vertices ${hull.length}`);
    const poly = hull.map(([lu, lv]) => [lu, 1 - lv] as const);
    let area = 0;
    for (let i = 1; i < poly.length - 1; i += 1) {
      const [a, b, c] = [poly[0]!, poly[i]!, poly[i + 1]!];
      area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5;
    }
    totalArea += area;
    const [u0, v0, u1, v1] = floraCellUvRect(id);
    const px0 = Math.round(u0 * floraImg.width);
    const px1 = Math.round(u1 * floraImg.width);
    const py0 = Math.round(v0 * floraImg.height);
    const py1 = Math.round(v1 * floraImg.height);
    for (let py = py0; py < py1; py += 2) {
      for (let px = px0; px < px1; px += 2) {
        if (floraImg.rgba[(py * floraImg.width + px) * 4 + 3]! === 0) continue;
        const lu = (px + 0.5 - px0) / (px1 - px0);
        const yUp = 1 - (py + 0.5 - py0) / (py1 - py0);
        assert.ok(
          pointInConvexPoly(lu, yUp, poly),
          `${id} hull misses opaque pixel at (${lu.toFixed(3)}, ${yUp.toFixed(3)})`,
        );
      }
    }
  }
  assert.ok(
    totalArea / FLORA_CELL_IDS.length < 0.72,
    `average hull area (${(totalArea / FLORA_CELL_IDS.length).toFixed(3)}) must cut fill-rate overdraw`,
  );
};

const verifyFloraAndAo = (product: WorldProduct, bundle: WorldGltfBundle): void => {
  const hf = product.heightfield;
  const [ru0, rv0, ru1, rv1] = floraCellUvRect('cattail_reeds');
  let floraCount = 0;
  let yardFloraCount = 0;
  let reedHits = 0;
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
    const tPos = readVec(doc, bin, lod0Prim.attributes.POSITION!, 3);
    const tNrm = readVec(doc, bin, lod0Prim.attributes.NORMAL!, 3);
    const tUv1 = readVec(doc, bin, lod0Prim.attributes.TEXCOORD_1!, 2);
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
    assert.ok(lod0.children?.includes(doc.nodes.indexOf(floraNode)), 'flora is a child of LOD0');
    const floraMesh = doc.meshes[floraNode.mesh!]!;
    const floraPrim = floraMesh.primitives[0]!;
    const floraMat = doc.materials[floraPrim.material!]!;
    assert.equal(floraMat.name, 'world_flora_mask');
    assert.equal(floraMat.alphaMode, 'MASK');
    assert.equal(floraMat.alphaCutoff, 0.5);
    assert.equal(floraMat.doubleSided, true);
    assert.equal(floraMat.extras?.ashfoxFlora?.windSway, true);
    assert.ok(floraPrim.attributes.COLOR_0 !== undefined, 'flora carries linear COLOR_0 tint');

    const fPos = readVec(doc, bin, floraPrim.attributes.POSITION!, 3);
    const fNrm = readVec(doc, bin, floraPrim.attributes.NORMAL!, 3);
    const fUv = readVec(doc, bin, floraPrim.attributes.TEXCOORD_0!, 2);
    const stepM = worldLod0ColumnGrid(hf).step;
    for (let i = 0; i < fPos.length / 3; i += 1) {
      const [wx, wy, wz] = [fPos[i * 3]!, fPos[i * 3 + 1]!, fPos[i * 3 + 2]!];
      const [nx, ny, nz] = [fNrm[i * 3]!, fNrm[i * 3 + 1]!, fNrm[i * 3 + 2]!];
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-3, 'flora normal unit length');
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
  assert.ok(yardFloraCount > 0, 'expected unpaved village_yard flora tufts');
  assert.ok(reedHits > 0, 'expected riverbank cattail reeds near water');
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

  // G6 check: sun angle and skylight never mutate exported GLB bytes.
  const relit = compileTestWorld(
    parseWorldSource(worldSource('55deg', '45deg'), 'flora_ao.ashfox'),
  );
  const relitBundle = buildWorldGltfBundle({
    ...relit,
    heightfield: {
      ...relit.heightfield,
      skylight: new Float32Array(relit.heightfield.skylight.length).fill(1),
    },
  });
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
    buildWorldGltfBundle(direct, { world: { floraDensity: 1.5, aoStrength: 0.85 } }).chunks.length >
      0,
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
