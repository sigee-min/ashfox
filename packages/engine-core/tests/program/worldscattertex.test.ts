import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '../../src';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import {
  ATLAS_TILE_UV_RECTS,
  TERRAIN_ATLAS_SPEC,
  buildTerrainPbrAtlas,
  propRoleSlotIndex,
  propRoleUvRect,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  buildSpeciesGrid,
  decodeVoxelY,
  hashString,
  type VoxelGrid,
} from '../../src/export/targets/gltf/world/worldPropShapes';
import {
  PROP_TEXELS_PER_METER,
  buildProceduralPropBundle,
} from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildVillagePropGrid } from '../../src/export/targets/gltf/world/worldVillageProps';
import { PROP_SURFACE_ROLES } from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { CHUNK_SHOOT_TEXTURE_INDICES } from '../../src/export/targets/gltf/world/worldChunk';
import { SHOOT_QUADRANT_UV_RECTS } from '../../src/export/targets/gltf/world/worldShootTex';
import { createMulberry32 } from '../../src/math/rng';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ) => Promise<{ issues: { numErrors: number; numWarnings: number; messages: unknown[] } }>;
};

interface GltfDoc {
  meshes: {
    name?: string;
    primitives: { attributes: Record<string, number>; indices?: number; material?: number }[];
  }[];
  materials: {
    name?: string;
    alphaMode?: string;
    alphaCutoff?: number;
    doubleSided?: boolean;
    pbrMetallicRoughness?: {
      baseColorTexture?: { index: number };
      metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number };
    extras?: { ashfoxFlora?: { windSway?: boolean }; ashfoxSss?: { thickness?: number } };
  }[];
  images: { name?: string; uri?: string }[];
}

const PROP_UV_RECTS = PROP_SURFACE_ROLES.map((r) => {
  const off = propRoleSlotIndex(r) * 4;
  return [
    ATLAS_TILE_UV_RECTS[off]!,
    ATLAS_TILE_UV_RECTS[off + 1]!,
    ATLAS_TILE_UV_RECTS[off + 2]!,
    ATLAS_TILE_UV_RECTS[off + 3]!,
  ] as const;
});

const SHOOT_UV_RECTS = Object.values(SHOOT_QUADRANT_UV_RECTS);

const inAnyPropSlot = (u: number, v: number): boolean =>
  PROP_UV_RECTS.some(
    ([u0, v0, u1, v1]) => u >= u0 - 1e-5 && u <= u1 + 1e-5 && v >= v0 - 1e-5 && v <= v1 + 1e-5,
  );

const inAnyShootQuad = (u: number, v: number): boolean =>
  SHOOT_UV_RECTS.some(
    ([u0, v0, u1, v1]) => u >= u0 - 1e-5 && u <= u1 + 1e-5 && v >= v0 - 1e-5 && v <= v1 + 1e-5,
  );

const verifyScatterChunk = (glb: Uint8Array, label: string, seen: Set<string>): number => {
  const { doc: rawDoc, bin } = parseGlb(glb);
  const doc = rawDoc as unknown as GltfDoc;
  const lod0Base = doc.meshes[0]?.name;
  let lod0Draws = 0;
  for (let meshIdx = 0; meshIdx < doc.meshes.length; meshIdx += 1) {
    const mesh = doc.meshes[meshIdx]!;
    const isScatterMesh =
      Boolean(mesh.name?.startsWith('scatter_')) ||
      Boolean(mesh.name?.endsWith('_scatter')) ||
      Boolean(mesh.name?.endsWith('_leaves'));
    const isLod0 =
      mesh.name === lod0Base ||
      mesh.name === `${lod0Base}_water` ||
      mesh.name === `${lod0Base}_flora` ||
      mesh.name === `${lod0Base}_scatter` ||
      mesh.name === `${lod0Base}_leaves` ||
      (Boolean(mesh.name?.startsWith('scatter_')) && !/_LOD[12](?:_leaves)?$/.test(mesh.name!));
    if (isLod0) lod0Draws += mesh.primitives.length;
    if (!isScatterMesh) continue;
    seen.add(mesh.name!);
    for (let primIdx = 0; primIdx < mesh.primitives.length; primIdx += 1) {
      const prim = mesh.primitives[primIdx]!;
      const a = prim.attributes;
      for (const req of ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', 'COLOR_0']) {
        assert.ok(a[req] !== undefined, `${label} ${mesh.name} missing ${req}`);
      }
      assert.ok(prim.material !== undefined, `${label} ${mesh.name} missing material`);
      const mat = doc.materials[prim.material]!;
      assert.notEqual(mat.name, 'world_foliage_mask', `${mesh.name} legacy foliage card purged`);
      const isLeafBlock = mat.name === 'world_leaf_block';
      if (isLeafBlock) {
        assert.equal(mat.alphaMode, 'MASK', `${mesh.name} leaf block must use MASK`);
        assert.equal(mat.alphaCutoff, 0.5, `${mesh.name} leaf block alphaCutoff 0.5`);
        assert.equal(mat.doubleSided, false, `${mesh.name} leaf block doubleSided false`);
        assert.ok(
          a.TEXCOORD_1 !== undefined,
          `${label} ${mesh.name} leaf block missing TEXCOORD_1`,
        );
        assert.equal(mat.extras?.ashfoxFlora?.windSway, true, `${mesh.name} leaf block windSway`);
        assert.ok(mat.extras?.ashfoxSss !== undefined, `${mesh.name} leaf block missing ashfoxSss`);
        assert.equal(
          mat.pbrMetallicRoughness?.baseColorTexture?.index,
          CHUNK_SHOOT_TEXTURE_INDICES.baseColor,
          `${mesh.name} shoot baseColor`,
        );
        assert.equal(
          mat.pbrMetallicRoughness?.metallicRoughnessTexture?.index,
          CHUNK_SHOOT_TEXTURE_INDICES.metallicRoughness,
          `${mesh.name} shoot mr`,
        );
        assert.equal(
          mat.normalTexture?.index,
          CHUNK_SHOOT_TEXTURE_INDICES.normal,
          `${mesh.name} shoot normalTexture`,
        );
        assert.equal(
          doc.images[CHUNK_SHOOT_TEXTURE_INDICES.baseColor]?.uri,
          'textures/shoot_base.png',
        );
        assert.equal(
          doc.images[CHUNK_SHOOT_TEXTURE_INDICES.metallicRoughness]?.uri,
          'textures/shoot_mr.png',
        );
        assert.equal(
          doc.images[CHUNK_SHOOT_TEXTURE_INDICES.normal]?.uri,
          'textures/shoot_normal.png',
        );
      } else {
        assert.equal(mat.name, 'world_scatter');
        assert.equal(mat.alphaMode, undefined, `${mesh.name} world_scatter must stay OPAQUE`);
        assert.equal(Boolean(mat.doubleSided), false, `${mesh.name} world_scatter FrontSide`);
        assert.ok(
          a.TEXCOORD_1 !== undefined,
          `${label} ${mesh.name} world_scatter missing TEXCOORD_1`,
        );
        assert.equal(
          mat.pbrMetallicRoughness?.baseColorTexture?.index,
          0,
          `${mesh.name} baseColor`,
        );
        assert.equal(
          mat.pbrMetallicRoughness?.metallicRoughnessTexture?.index,
          1,
          `${mesh.name} mr`,
        );
        assert.equal(mat.normalTexture?.index, 2, `${mesh.name} normalTexture`);
        assert.equal(doc.images[0]?.uri, 'textures/terrain_base.png');
        assert.equal(doc.images[2]?.uri, 'textures/terrain_normal.png');
      }

      const decoded = decodePrimitive(rawDoc, bin, { mesh: meshIdx }, primIdx);
      const norm = decoded.normals;
      const uv = decoded.uvs;
      const tan = decoded.tangents!;
      const idx = decoded.indices;
      const vCount = uv.length / 2;
      for (let v = 0; v < vCount; v += 1) {
        const [tu, tv] = [uv[v * 2]!, uv[v * 2 + 1]!];
        assert.ok(Number.isFinite(tu) && Number.isFinite(tv), `${mesh.name} non-finite UV`);
        assert.ok(tu >= 0 && tu <= 1 && tv >= 0 && tv <= 1, `${mesh.name} UV out of [0,1]`);
        assert.ok(
          isLeafBlock ? inAnyShootQuad(tu, tv) : inAnyPropSlot(tu, tv),
          `${mesh.name} UV (${tu},${tv}) outside expected ${isLeafBlock ? 'shoot quadrant' : 'prop atlas'}`,
        );
        const [tx, ty, tz, tw] = [tan[v * 4]!, tan[v * 4 + 1]!, tan[v * 4 + 2]!, tan[v * 4 + 3]!];
        const tLen = Math.hypot(tx, ty, tz);
        assert.ok(
          Math.abs(tLen - 1) < 0.02 && Math.abs(Math.abs(tw) - 1) < 0.02,
          `${mesh.name} tangent`,
        );
        const dotNt = tx * norm[v * 3]! + ty * norm[v * 3 + 1]! + tz * norm[v * 3 + 2]!;
        assert.ok(Math.abs(dotNt) < 0.025, `${mesh.name} tangent not orthogonal (dot=${dotNt})`);
      }
      for (let t = 0; t + 2 < idx.length; t += 3) {
        const [i0, i1, i2] = [idx[t]!, idx[t + 1]!, idx[t + 2]!];
        const area = Math.abs(
          (uv[i1 * 2]! - uv[i0 * 2]!) * (uv[i2 * 2 + 1]! - uv[i0 * 2 + 1]!) -
            (uv[i2 * 2]! - uv[i0 * 2]!) * (uv[i1 * 2 + 1]! - uv[i0 * 2 + 1]!),
        );
        assert.ok(area > 1e-8, `${mesh.name} degenerate UV triangle`);
      }
    }
  }
  return lod0Draws;
};

const FOREST_WORLD = `ashfox 1
world scatter_tex_forest {
  terrain { size = 128u; chunk_size = 64u; streaming = true; sea_level = -20; seed = 42; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 18; climate = temperate; blend = 10; }
  scatter oaks { asset = oak_tree; biome = any; density = 0.55; min_spacing = 4; }
  scatter pines { asset = pine_tree; biome = any; density = 0.55; min_spacing = 4; }
  scatter birches { asset = birch_tree; biome = any; density = 0.55; min_spacing = 4; }
  scatter palms { asset = palm_tree; biome = any; density = 0.55; min_spacing = 4; }
  scatter dead { asset = dead_tree; biome = any; density = 0.25; min_spacing = 6; }
  scatter shrubs { asset = berry_shrub; biome = any; density = 0.35; min_spacing = 4; }
  scatter boulders { asset = granite_boulder; biome = any; density = 0.35; min_spacing = 4; }
}`;

const VILLAGE_WORLD = `ashfox 1
world scatter_tex_village {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 192u; chunk_size = 64u; streaming = true; sea_level = -10; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region hill { landform = continent; at = (0, 0); radius = 96; elevation = 24; climate = temperate; blend = 12; }
  settlement market_town {
    at = (-36, 28);
    radius = 38;
    plan = crossroads;
    center = market_square;
    dressing = high;
    buildings { tavern as inn; blacksmith as forge; timber_house as cottage; }
  }
  settlement well_hamlet {
    at = (44, -32);
    radius = 28;
    plan = plaza_ring;
    center = well;
    dressing = high;
    buildings { timber_house as hut; }
  }
}`;

const VILLAGE_SIZES = {
  tavern: [14, 16, 12] as const,
  blacksmith: [12, 14, 10] as const,
  timber_house: [10, 14, 10] as const,
};

const gridRoles = (grid: VoxelGrid): Set<string> => {
  const out = new Set<string>();
  for (const c of grid.cells.values()) if (!Array.isArray(c) && 'role' in c) out.add(c.role);
  return out;
};

const run = async (): Promise<void> => {
  const forestBundle = buildWorldGltfBundle(
    compileTestWorld(parseWorldSource(FOREST_WORLD, 'forest.ashfox')),
  );
  const villageBundle = buildWorldGltfBundle(
    compileTestWorld(parseWorldSource(VILLAGE_WORLD, 'village.ashfox'), VILLAGE_SIZES),
  );
  const checkBundle = async (
    bundle: WorldGltfBundle,
    label: string,
    expected: readonly string[],
  ) => {
    const seen = new Set<string>();
    const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
    for (const chunk of bundle.chunks) {
      const lod0Draws = verifyScatterChunk(chunk.glbBytes, `${label}/${chunk.glbPath}`, seen);
      assert.equal(
        chunk.meta.drawCallsLod0,
        lod0Draws,
        `${label}/${chunk.glbPath} drawCallsLod0 must match emitted LOD0 + scatter primitives`,
      );
      const rep = await validator.validateBytes(chunk.glbBytes, {
        externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
      });
      assert.equal(
        rep.issues.numErrors,
        0,
        `${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
      );
      assert.equal(
        rep.issues.numWarnings,
        0,
        `${chunk.glbPath}: ${JSON.stringify(rep.issues.messages)}`,
      );
    }
    for (const name of expected) assert.ok(seen.has(name), `${label} missing ${name}`);
  };
  await checkBundle(forestBundle, 'forest', [
    'scatter_oak_tree',
    'scatter_pine_tree',
    'scatter_birch_tree',
    'scatter_palm_tree',
    'c_0_0_lod0_scatter',
  ]);
  await checkBundle(villageBundle, 'village', ['c_1_0_lod0_scatter', 'c_1_1_lod0_scatter']);
  assert.ok(
    villageBundle.chunks.some(
      (c) =>
        c.meta.poiCount >= 0 && /_lod0_scatter/u.test(Buffer.from(c.glbBytes).toString('latin1')),
    ),
    'village bundle must export coalesced scatter/prop meshes',
  );

  // Verify grounded bark trunk voxel grids + alpha-cutout botanical canopy bundles.
  const oakGrid = buildSpeciesGrid('oak_tree', createMulberry32(hashString('oak_tree')));
  const birchGrid = buildSpeciesGrid('birch_tree', createMulberry32(hashString('birch_tree')));
  const deadGrid = buildSpeciesGrid('dead_tree', createMulberry32(hashString('dead_tree')));
  const pineGrid = buildSpeciesGrid('pine_tree', createMulberry32(hashString('pine_tree')));
  const palmGrid = buildSpeciesGrid('palm_tree', createMulberry32(hashString('palm_tree')));
  for (const purged of [
    'prop_bark_top',
    'prop_leaf_birch',
    'prop_leaf_needle',
    'prop_leaf_frond',
  ]) {
    assert.equal(
      (PROP_SURFACE_ROLES as readonly string[]).includes(purged),
      false,
      `${purged} purged from PROP_SURFACE_ROLES`,
    );
  }
  assert.ok(gridRoles(oakGrid).has('prop_bark') && !gridRoles(oakGrid).has('prop_leaf_broad'));
  assert.ok(
    gridRoles(birchGrid).has('prop_bark_pale') && !gridRoles(birchGrid).has('prop_leaf_broad'),
  );
  assert.ok(gridRoles(deadGrid).has('prop_bark'));
  assert.ok(gridRoles(pineGrid).has('prop_bark'));
  assert.ok(gridRoles(palmGrid).has('prop_bark'));

  // Dedicated 512x512 shoot atlas PNGs shipped alongside terrain textures.
  for (const shootPath of [
    'chunks/textures/shoot_base.png',
    'chunks/textures/shoot_mr.png',
    'chunks/textures/shoot_normal.png',
  ]) {
    const tex = forestBundle.textures.find((t) => t.path === shootPath);
    assert.ok(tex, `missing ${shootPath}`);
    const dec = decodePngBytesRgba(tex.bytes);
    assert.ok(dec && dec.width === 512 && dec.height === 512, `${shootPath} must be 512x512`);
  }

  const pineBundle = buildProceduralPropBundle('pine_tree');
  assert.ok(pineBundle.leafBlocks !== null, 'pine_tree must export radiating needle boughs');
  let pineMaxY = 0;
  for (let i = 1; i < pineBundle.leafBlocks.positions.length; i += 3) {
    if (pineBundle.leafBlocks.positions[i]! > pineMaxY) {
      pineMaxY = pineBundle.leafBlocks.positions[i]!;
    }
  }
  assert.ok(pineMaxY >= 10, `pine_tree spire max height ${pineMaxY.toFixed(2)}m must be >= 10m`);
  assert.equal(buildProceduralPropBundle('dead_tree').leafBlocks, null);
  assert.ok(buildProceduralPropBundle('village_hedge').leafBlocks !== null);
  const birchTrunk = buildProceduralPropBundle('birch_tree').trunk;
  const [bpU0, bpV0, bpU1, bpV1] = propRoleUvRect('prop_bark_pale');
  assert.ok(
    birchTrunk.uvs.some(
      (u, idx) =>
        (idx & 1) === 0 &&
        u >= bpU0 - 1e-5 &&
        u <= bpU1 + 1e-5 &&
        birchTrunk.uvs[idx + 1]! >= bpV0 - 1e-5 &&
        birchTrunk.uvs[idx + 1]! <= bpV1 + 1e-5,
    ),
    'birch_tree trunk must sample chalk-white prop_bark_pale slot',
  );
  const rootCells = [...oakGrid.cells.keys()].filter((k) => decodeVoxelY(k) === 0);
  assert.ok(rootCells.length >= 4, 'oak_tree must have exposed root flare at y=0');

  const wellRoles = gridRoles(buildVillagePropGrid('village_well')!);
  assert.ok(
    wellRoles.has('prop_stone_cut') && wellRoles.has('prop_water') && wellRoles.has('prop_thatch'),
  );
  const lanternRoles = gridRoles(buildVillagePropGrid('village_lantern')!);
  assert.ok(lanternRoles.has('prop_metal') && lanternRoles.has('prop_glass_glow'));

  for (const asset of [
    'village_well',
    'village_fountain',
    'village_hearth',
    'market_stall',
    'village_lantern',
    'village_bench',
    'village_crates',
    'village_cart',
    'village_garden',
    'village_fence',
    'village_signpost',
  ]) {
    const geom = buildProceduralPropBundle(asset).trunk;
    assert.ok(
      geom.positions.length > 0 && geom.uvs.length / 2 === geom.positions.length / 3,
      asset,
    );
  }
  const oakGeom = buildProceduralPropBundle('oak_tree').trunk;
  assert.equal(oakGeom.uvs.length / 2, oakGeom.positions.length / 3);

  // Permanent CI gate: 16px/m world-scale UV density + crisp high-contrast bark/leaf PBR tiles.
  for (const asset of [
    'oak_tree',
    'pine_tree',
    'birch_tree',
    'palm_tree',
    'dead_tree',
    'berry_shrub',
  ]) {
    const g = buildProceduralPropBundle(asset).trunk;
    for (let t = 0; t + 2 < g.indices.length; t += 3) {
      const [i0, i1, i2] = [g.indices[t]!, g.indices[t + 1]!, g.indices[t + 2]!];
      const worldEdge = Math.hypot(
        g.positions[i1 * 3]! - g.positions[i0 * 3]!,
        g.positions[i1 * 3 + 1]! - g.positions[i0 * 3 + 1]!,
        g.positions[i1 * 3 + 2]! - g.positions[i0 * 3 + 2]!,
      );
      const texEdge = Math.hypot(
        (g.uvs[i1 * 2]! - g.uvs[i0 * 2]!) * TERRAIN_ATLAS_SPEC.width,
        (g.uvs[i1 * 2 + 1]! - g.uvs[i0 * 2 + 1]!) * TERRAIN_ATLAS_SPEC.height,
      );
      const density = texEdge / Math.max(1e-4, worldEdge);
      assert.ok(
        density >= PROP_TEXELS_PER_METER * 0.85 && density <= PROP_TEXELS_PER_METER * 1.15,
        `${asset} texel density ${density.toFixed(2)}px/m outside 16px/m target`,
      );
      void i2;
    }
  }
  const atlas = buildTerrainPbrAtlas();
  const baseImg = decodePngBytesRgba(atlas.baseColorPng)!;
  const normImg = decodePngBytesRgba(atlas.normalPng)!;
  for (const role of ['prop_bark', 'prop_bark_pale', 'prop_leaf_broad'] as const) {
    const slot = propRoleSlotIndex(role);
    const x0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4]! * baseImg.width);
    const y0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4 + 1]! * baseImg.height);
    let [lo, hi, maxSlope] = [255, 0, 0];
    for (let y = 0; y < TERRAIN_ATLAS_SPEC.tilePx; y += 1) {
      for (let x = 0; x < TERRAIN_ATLAS_SPEC.tilePx; x += 1) {
        const off = ((y0 + y) * baseImg.width + x0 + x) * 4;
        lo = Math.min(lo, baseImg.rgba[off]!);
        hi = Math.max(hi, baseImg.rgba[off]!);
        maxSlope = Math.max(
          maxSlope,
          Math.hypot(normImg.rgba[off]! / 255 - 0.5, normImg.rgba[off + 1]! / 255 - 0.5),
        );
      }
    }
    assert.ok(hi - lo >= 95, `${role} contrast ${hi - lo} must be >= 95`);
    assert.ok(maxSlope >= 0.08, `${role} normal relief ${maxSlope.toFixed(3)} must be >= 0.08`);
  }

  console.log(
    'worldscattertex: all forest + village scatter GLBs carry valid UVs, tangents, and shared PBR atlas',
  );
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
