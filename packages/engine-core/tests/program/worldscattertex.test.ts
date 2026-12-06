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
} from '../../src/export/targets/gltf/world/worldAtlas';
import { PROP_SURFACE_ROLES } from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { createMulberry32 } from '../../src/math/rng';
import {
  buildSpeciesGrid,
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  hashString,
  voxelKey,
  type VoxelGrid,
} from '../../src/export/targets/gltf/world/worldPropShapes';
import {
  PROP_TEXELS_PER_METER,
  buildProceduralPropBundle,
} from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildVillagePropGrid } from '../../src/export/targets/gltf/world/worldVillageProps';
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

const inAnyPropSlot = (u: number, v: number): boolean =>
  PROP_UV_RECTS.some(
    ([u0, v0, u1, v1]) => u >= u0 - 1e-5 && u <= u1 + 1e-5 && v >= v0 - 1e-5 && v <= v1 + 1e-5,
  );

const verifyScatterChunk = (glb: Uint8Array, label: string, seen: Set<string>): number => {
  const { doc: rawDoc, bin } = parseGlb(glb);
  const doc = rawDoc as unknown as GltfDoc;
  const lod0Base = doc.meshes[0]?.name;
  let lod0Draws = 0;
  for (let meshIdx = 0; meshIdx < doc.meshes.length; meshIdx += 1) {
    const mesh = doc.meshes[meshIdx]!;
    const isLod0 =
      mesh.name === lod0Base ||
      mesh.name === `${lod0Base}_water` ||
      mesh.name === `${lod0Base}_flora`;
    if (isLod0) lod0Draws += mesh.primitives.length;
    const isCoalescedScatter = Boolean(mesh.name?.endsWith('_scatter'));
    const isInstancedScatter = Boolean(mesh.name?.startsWith('scatter_'));
    if (!isCoalescedScatter && !isInstancedScatter) continue;
    assert.ok(
      mesh.primitives.length <= 3,
      `${label} ${mesh.name} has ${mesh.primitives.length} (>3) scatter primitives`,
    );
    const isLod0Scatter =
      mesh.name === `${lod0Base}_scatter` ||
      (isInstancedScatter && !mesh.name?.endsWith('_LOD1') && !mesh.name?.endsWith('_LOD2'));
    if (isLod0Scatter) lod0Draws += mesh.primitives.length;
    for (let primIdx = 0; primIdx < mesh.primitives.length; primIdx += 1) {
      const prim = mesh.primitives[primIdx]!;
      const a = prim.attributes;
      for (const req of ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', 'COLOR_0']) {
        assert.ok(a[req] !== undefined, `${label} ${mesh.name} missing ${req}`);
      }
      assert.ok(prim.material !== undefined, `${label} ${mesh.name} missing material`);
      const mat = doc.materials[prim.material]!;
      if (mat.name) seen.add(mat.name);
      const isFoliageCard = mat.name === 'world_foliage_mask';
      const isLeafBlock = mat.name === 'world_leaf_block';
      if (isFoliageCard) {
        assert.equal(mat.alphaMode, 'MASK', `${mesh.name} alphaMode`);
        assert.equal(mat.doubleSided, true, `${mesh.name} doubleSided`);
        assert.equal(mat.pbrMetallicRoughness?.baseColorTexture?.index, 4, `${mesh.name} floraTex`);
        assert.equal(doc.images[4]?.uri, 'textures/flora_base.png');
        assert.ok(a.TEXCOORD_1 !== undefined, `${label} ${mesh.name} missing TEXCOORD_1`);
        assert.equal(mat.extras?.ashfoxFlora?.windSway, true, `${mesh.name} windSway`);
        assert.ok(mat.extras?.ashfoxSss !== undefined, `${mesh.name} missing ashfoxSss`);
      } else {
        if (isLeafBlock) {
          assert.equal(mat.alphaMode, 'MASK', `${mesh.name} leaf block must use MASK`);
          assert.equal(mat.alphaCutoff, 0.5, `${mesh.name} leaf block alphaCutoff 0.5`);
          assert.equal(mat.doubleSided, false, `${mesh.name} leaf block doubleSided`);
          assert.ok(
            a.TEXCOORD_1 !== undefined,
            `${label} ${mesh.name} leaf block missing TEXCOORD_1`,
          );
          assert.equal(mat.extras?.ashfoxFlora?.windSway, true, `${mesh.name} leaf block windSway`);
          assert.ok(
            mat.extras?.ashfoxSss !== undefined,
            `${mesh.name} leaf block missing ashfoxSss`,
          );
        }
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
        if (!isFoliageCard) {
          assert.ok(
            inAnyPropSlot(tu, tv),
            `${mesh.name} UV (${tu},${tv}) outside prop atlas slots`,
          );
        }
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
  scatter oaks { asset = oak_tree; biome = any; density = 0.25; min_spacing = 6; }
  scatter pines { asset = pine_tree; biome = any; density = 0.25; min_spacing = 6; }
  scatter birches { asset = birch_tree; biome = any; density = 0.25; min_spacing = 6; }
  scatter palms { asset = palm_tree; biome = any; density = 0.25; min_spacing = 6; }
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
    'world_scatter',
    'world_leaf_block',
    'world_foliage_mask',
  ]);
  await checkBundle(villageBundle, 'village', ['world_scatter']);
  assert.ok(
    villageBundle.chunks.some(
      (c) =>
        c.meta.drawCallsLod0 <= 12 && /_scatter/u.test(Buffer.from(c.glbBytes).toString('latin1')),
    ),
    'village bundle coalesces POI scatter under draw-call budget',
  );

  // Verify grounded bark trunk voxel grids + alpha-cutout botanical canopy bundles.
  const oakGrid = buildSpeciesGrid('oak_tree', createMulberry32(hashString('oak_tree')));
  const birchGrid = buildSpeciesGrid('birch_tree', createMulberry32(hashString('birch_tree')));
  const deadGrid = buildSpeciesGrid('dead_tree', createMulberry32(hashString('dead_tree')));
  const pineGrid = buildSpeciesGrid('pine_tree', createMulberry32(hashString('pine_tree')));
  const palmGrid = buildSpeciesGrid('palm_tree', createMulberry32(hashString('palm_tree')));
  assert.ok(gridRoles(oakGrid).has('prop_bark') && !gridRoles(oakGrid).has('prop_leaf_broad'));
  assert.ok(
    gridRoles(birchGrid).has('prop_bark_pale') && !gridRoles(birchGrid).has('prop_leaf_broad'),
  );
  assert.ok(gridRoles(deadGrid).has('prop_bark'));
  assert.ok(gridRoles(pineGrid).has('prop_bark') && !gridRoles(pineGrid).has('prop_leaf_needle'));
  assert.ok(gridRoles(palmGrid).has('prop_bark') && !gridRoles(palmGrid).has('prop_leaf_frond'));

  const pineBundle = buildProceduralPropBundle('pine_tree');
  assert.ok(pineBundle.leafBlocks !== null, 'pine_tree must export layered voxel spire');
  let pineMaxY = 0;
  for (let i = 1; i < pineBundle.leafBlocks.positions.length; i += 3) {
    if (pineBundle.leafBlocks.positions[i]! > pineMaxY) {
      pineMaxY = pineBundle.leafBlocks.positions[i]!;
    }
  }
  assert.ok(pineMaxY >= 14, `pine_tree spire max height ${pineMaxY.toFixed(2)}m must be >= 14m`);
  assert.equal(buildProceduralPropBundle('dead_tree').leafBlocks, null);
  assert.equal(buildProceduralPropBundle('dead_tree').foliage, null);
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
  for (const role of [
    'prop_bark',
    'prop_bark_pale',
    'prop_leaf_broad',
    'prop_leaf_birch',
    'prop_leaf_needle',
    'prop_leaf_frond',
  ] as const) {
    const slot = propRoleSlotIndex(role);
    const x0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4]! * baseImg.width);
    const y0 = Math.round(ATLAS_TILE_UV_RECTS[slot * 4 + 1]! * baseImg.height);
    let [lo, hi, maxSlope, skyGap] = [255, 0, 0, 0];
    for (let y = 0; y < TERRAIN_ATLAS_SPEC.tilePx; y += 1) {
      for (let x = 0; x < TERRAIN_ATLAS_SPEC.tilePx; x += 1) {
        const off = ((y0 + y) * baseImg.width + x0 + x) * 4;
        lo = Math.min(lo, baseImg.rgba[off]!);
        hi = Math.max(hi, baseImg.rgba[off]!);
        if (baseImg.rgba[off + 3]! < 128) skyGap += 1;
        maxSlope = Math.max(
          maxSlope,
          Math.hypot(normImg.rgba[off]! / 255 - 0.5, normImg.rgba[off + 1]! / 255 - 0.5),
        );
      }
    }
    assert.ok(hi - lo >= 100, `${role} contrast ${hi - lo} must be >= 100`);
    assert.ok(maxSlope >= 0.08, `${role} normal relief ${maxSlope.toFixed(3)} must be >= 0.08`);
    if (role === 'prop_leaf_broad' || role === 'prop_leaf_birch' || role === 'prop_leaf_needle') {
      const gapFrac = skyGap / (TERRAIN_ATLAS_SPEC.tilePx * TERRAIN_ATLAS_SPEC.tilePx);
      assert.ok(
        gapFrac >= 0.1 && gapFrac <= 0.28,
        `${role} transparent sky-gap ${(gapFrac * 100).toFixed(1)}% outside 10%-28%`,
      );
    }
  }

  // Permanent CI gate: zero floating trunk gaps or detached leaves (100% 6-face connectivity from y=0).
  const dirs6 = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ] as const;
  for (const asset of [
    'oak_tree',
    'pine_tree',
    'birch_tree',
    'palm_tree',
    'dead_tree',
    'berry_shrub',
  ]) {
    for (let s = 1; s <= 4; s += 1) {
      const grid = buildSpeciesGrid(asset, createMulberry32(hashString(`${asset}:${s}`)));
      const seen = new Set<number>();
      const queue: [number, number, number][] = [];
      for (const k of grid.cells.keys()) {
        const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
        if (y === 0) {
          seen.add(k);
          queue.push([x, y, z]);
        }
      }
      for (let i = 0; i < queue.length; i += 1) {
        const [cx, cy, cz] = queue[i]!;
        for (const [dx, dy, dz] of dirs6) {
          const nk = voxelKey(cx + dx, cy + dy, cz + dz);
          if (grid.cells.has(nk) && !seen.has(nk)) {
            seen.add(nk);
            queue.push([cx + dx, cy + dy, cz + dz]);
          }
        }
      }
      assert.equal(seen.size, grid.cells.size, `${asset}#${s} has floating disconnected voxels`);
      const minCells =
        asset === 'berry_shrub' ? 4 : asset === 'palm_tree' ? 14 : asset === 'dead_tree' ? 20 : 18;
      assert.ok(grid.cells.size >= minCells, `${asset}#${s} missing trunk`);
      if (asset !== 'dead_tree') {
        assert.ok(buildProceduralPropBundle(asset).leafBlocks !== null, `${asset} missing crown`);
      }
    }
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
