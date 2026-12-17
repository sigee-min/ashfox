import { propRoles } from '../support/atlas';
import { testLayer, testRects, testSpec } from '../support/atlas';
import { testAtlas } from '../support/atlas';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { decodePngBytesRgba } from '../../src';
import {
  buildWorldGltfBundle,
  type WorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';

import { parseWorldSource } from '../../src/project/world';
import { NATURAL_PROP_IMPORTS, compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';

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

interface GltfDoc {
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
    pbrMetallicRoughness?: {
      baseColorTexture?: { index: number };
      metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number };
    extras?: {
      ashfoxFlora?: { windSway?: boolean };
      ashfoxSss?: { strength?: number };
    };
  }[];
  images: { name?: string; uri?: string }[];
  textures: { source?: number; sampler?: number; name?: string }[];
  samplers: { magFilter?: number; minFilter?: number }[];
}

import { buildSurfaceRegistry } from '../../src/export/targets/gltf/world/surfaceRegistry';
const propRects = (bundle: WorldGltfBundle) => {
  const registry = buildSurfaceRegistry(testSurfaceCatalog, bundle.surfaceIds, testSpec.tilePx);
  const { cols, rows } = registry.spec;
  const roles = new Set<string>(propRoles);
  return registry.ids.flatMap((id, layer) => {
    const surface = testSurfaceCatalog.surfaces.find((s) => s.id === id)!;
    if (
      surface.recipe.schema !== 'leaf_cluster' &&
      !surface.value.tiles.some((tile) => roles.has(tile))
    )
      return [];
    const x = layer % cols,
      y = Math.floor(layer / cols);
    return [[x / cols, y / rows, (x + 1) / cols, (y + 1) / rows] as const];
  });
};

const inAnyRect = (
  rects: readonly (readonly [number, number, number, number])[],
  u: number,
  v: number,
): boolean =>
  rects.some(
    ([u0, v0, u1, v1]) => u >= u0 - 1e-4 && u <= u1 + 1e-4 && v >= v0 - 1e-4 && v <= v1 + 1e-4,
  );

const verifyChunkMeshes = (
  glb: Uint8Array,
  label: string,
  seen: Set<string>,
  rects: ReturnType<typeof propRects>,
): number => {
  const { doc: rawDoc, bin } = parseGlb(glb);
  const doc = rawDoc as unknown as GltfDoc;
  const lod0Base = doc.meshes[0]?.name;
  let lod0Draws = 0;
  for (let meshIdx = 0; meshIdx < doc.meshes.length; meshIdx += 1) {
    const mesh = doc.meshes[meshIdx]!;
    const isGlowMesh = Boolean(mesh.name?.endsWith('_scatter_glow'));
    const isScatterMesh =
      Boolean(mesh.name?.startsWith('scatter_')) ||
      Boolean(mesh.name?.endsWith('_scatter')) ||
      isGlowMesh;
    const isLeafMesh = Boolean(mesh.name?.endsWith('_leaves'));
    const isLod0 =
      mesh.name === lod0Base ||
      mesh.name === `${lod0Base}_wood` ||
      mesh.name === `${lod0Base}_water` ||
      mesh.name === `${lod0Base}_flora` ||
      mesh.name === `${lod0Base}_leaves` ||
      mesh.name === `${lod0Base}_scatter` ||
      mesh.name === `${lod0Base}_scatter_glow` ||
      (Boolean(mesh.name?.startsWith('scatter_')) && !/_LOD[12]$/.test(mesh.name!));
    if (isLod0) lod0Draws += mesh.primitives.length;
    if (!isScatterMesh && !isLeafMesh) continue;
    seen.add(mesh.name!);
    for (let primIdx = 0; primIdx < mesh.primitives.length; primIdx += 1) {
      const prim = mesh.primitives[primIdx]!;
      const a = prim.attributes;
      const reqs = isLeafMesh
        ? ['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0', 'TEXCOORD_1', 'COLOR_0']
        : ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', 'COLOR_0'];
      for (const req of reqs) {
        assert.ok(a[req] !== undefined, `${label} ${mesh.name} missing ${req}`);
      }
      const mat = doc.materials[prim.material!]!;
      if (isLeafMesh) {
        assert.equal(mat.name, 'world_leaf_block');
        assert.equal(mat.alphaMode, 'MASK');
        assert.equal(mat.alphaCutoff, 0.5);
        assert.equal(mat.doubleSided, true);
        assert.equal(mat.extras?.ashfoxFlora?.windSway, true);
        assert.ok(mat.extras?.ashfoxSss !== undefined);
        assert.equal(
          (mat.extras?.ashfoxSss as { color?: unknown } | undefined)?.color,
          undefined,
          'world_leaf_block has no fixed lime SSS tint',
        );
        const texIdx = mat.pbrMetallicRoughness?.baseColorTexture?.index!;
        const tex = doc.textures[texIdx]!;
        assert.equal(doc.images[tex.source!]?.uri, 'textures/terrain_base.png');
        const sampler = doc.samplers[tex.sampler!]!;
        assert.equal(sampler.magFilter, 9728, 'leaf_base magFilter must be NEAREST');
        assert.equal(
          sampler.minFilter,
          9986,
          'leaf_base samples nearest texels with aligned 128px mips',
        );
        assert.ok(mat.normalTexture !== undefined, 'world_leaf_block binds cluster normal map');
        assert.equal(
          doc.images[doc.textures[mat.normalTexture!.index]!.source!]?.uri,
          'textures/terrain_normal.png',
        );
      } else {
        assert.equal(mat.name, isGlowMesh ? 'world_scatter_emissive' : 'world_scatter');
        assert.equal(mat.alphaMode, undefined);
        assert.equal(doc.images[0]?.uri, 'textures/terrain_base.png');
        assert.equal(doc.images[2]?.uri, 'textures/terrain_normal.png');
      }
      const decoded = decodePrimitive(rawDoc, bin, { mesh: meshIdx }, primIdx);
      const uv = decoded.uvs;
      for (let v = 0; v < uv.length / 2; v += 1) {
        const [tu, tv] = [uv[v * 2]!, uv[v * 2 + 1]!];
        assert.ok(
          inAnyRect(rects, tu, tv),
          `${mesh.name} UV (${tu},${tv}) outside expected atlas rect`,
        );
      }
    }
  }
  return lod0Draws;
};

const FOREST_WORLD = `ashfox 1
world scatter_tex_forest {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/trees/silver_birch.ashfox" as silver_birch;
  import "../structures/trees/savanna_cypress.ashfox" as savanna_cypress;
  import "../structures/trees/alpine_snag.ashfox" as alpine_snag;
${NATURAL_PROP_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; streaming = true; sea_level = -20; seed = 42; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 90; elevation = 18; climate = temperate; blend = 10; }
  scatter oaks { asset = english_oak; biome = any; density = 0.55; min_spacing = 6; avoid = [settlements]; }
  scatter pines { asset = scots_pine; biome = any; density = 0.55; min_spacing = 6; avoid = [settlements]; }
  scatter birches { asset = silver_birch; biome = any; density = 0.55; min_spacing = 6; avoid = [settlements]; }
  scatter palms { asset = savanna_cypress; biome = any; density = 0.55; min_spacing = 6; avoid = [settlements]; }
  scatter dead { asset = alpine_snag; biome = any; density = 0.25; min_spacing = 6; avoid = [settlements]; }
  scatter shrubs { asset = berry_bush; biome = any; density = 0.35; min_spacing = 5; }
  scatter boulders { asset = granite_boulder; biome = any; density = 0.35; min_spacing = 5; }
}`;

const VILLAGE_WORLD = `ashfox 1
world scatter_tex_village {
${VILLAGE_TREE_IMPORTS}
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

import { villageFiles } from '../support/sealvillages';

const run = async (): Promise<void> => {
  const forestBundle = buildWorldGltfBundle(
    compileTestWorld(parseWorldSource(FOREST_WORLD, 'forest.ashfox')),
  );
  const villageBundle = buildWorldGltfBundle(
    compileTestWorld(parseWorldSource(VILLAGE_WORLD, 'village.ashfox'), villageFiles),
  );

  const checkBundle = async (
    bundle: WorldGltfBundle,
    label: string,
    expected: readonly string[],
    forbidScatter = false,
  ) => {
    const seen = new Set<string>();
    const rects = propRects(bundle);
    const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
    for (const chunk of bundle.chunks) {
      const lod0Draws = verifyChunkMeshes(chunk.glbBytes, `${label}/${chunk.glbPath}`, seen, rects);
      assert.equal(chunk.meta.drawCallsLod0, lod0Draws, `${label}/${chunk.glbPath} drawCallsLod0`);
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
    if (forbidScatter) {
      for (const name of seen) {
        assert.ok(
          !name.includes('scatter'),
          `${label} must have 0 world_scatter meshes, saw ${name}`,
        );
      }
    }
  };

  await checkBundle(forestBundle, 'forest', ['c_0_0_lod0_leaves', 'c_0_0_lod1_leaves'], true);
  await checkBundle(villageBundle, 'village', ['c_1_0_lod0_scatter', 'c_1_1_lod0_scatter']);

  assert.ok(!forestBundle.textures.some((t) => t.path.endsWith('/leaf_base.png')));
  assert.equal(
    forestBundle.textures.some((t) => t.path.includes('shoot')),
    false,
    'zero legacy shoot textures in world bundle',
  );

  // Species bark layers live cleanly inside the Terrain Texture2DArray with crisp contrast.
  // Living barks are organic (bark=true, architecture=false); arch_timber_frame stays architectural.
  const atlas = testAtlas();
  const baseImg = decodePngBytesRgba(atlas.baseColorPng.bytes)!;
  const normImg = decodePngBytesRgba(atlas.normalPng.bytes)!;
  for (const bark of ['arch_oak_log', 'arch_birch_log', 'arch_spruce_bark', 'arch_palm_log']) {
    const slot = testLayer(bark);
    assert.equal(
      sourceTable(testSurfaceCatalog).bark.has(slot),
      true,
      `${bark} slot ${slot} is living bark`,
    );
    assert.equal(
      sourceTable(testSurfaceCatalog).flags[slot]?.architecture,
      false,
      `${bark} slot ${slot} is not architectural masonry/planks`,
    );
    const x0 = Math.round(testRects[slot * 4]! * baseImg.width);
    const y0 = Math.round(testRects[slot * 4 + 1]! * baseImg.height);
    let maxSlope = 0;
    for (let y = 0; y < testSpec.tilePx; y += 1) {
      for (let x = 0; x < testSpec.tilePx; x += 1) {
        const off = ((y0 + y) * baseImg.width + x0 + x) * 4;
        maxSlope = Math.max(
          maxSlope,
          Math.hypot(normImg.rgba[off]! / 255 - 0.5, normImg.rgba[off + 1]! / 255 - 0.5),
        );
      }
    }
    assert.ok(maxSlope >= 0.08, `${bark} normal relief ${maxSlope.toFixed(3)} >= 0.08`);
  }
  assert.equal(
    sourceTable(testSurfaceCatalog).flags[testLayer('arch_timber_frame')]?.architecture,
    true,
    'sawn arch_timber_frame remains architectural for buildings',
  );

  console.log('worldscattertex: Z3 voxel trees and 128x128 species leaf cluster atlas verified');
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
