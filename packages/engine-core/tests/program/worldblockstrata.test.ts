/**
 * Static world-block invariants: exhaustive terrain strata and atlas roles, and the greedy mesh
 * UV transform that terrain materials rely on.
 */
import assert from 'node:assert/strict';
import {
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
} from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import {
  ATLAS_SLOT_COUNT,
  ATLAS_POM_DEPTH_M,
  atlasSlotIndex,
  TERRAIN_ATLAS_TILES,
  resolveAnyTileLayer,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { PROP_SURFACE_ROLES } from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { buildTerrainPbrMaterial } from '../../src/export/targets/gltf/world/worldChunk';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { loadShowcasePropModelsCached } from '../support/propbundle';
import {
  STRATA_MID_DEPTH,
  TERRAIN_SURFACE_STRATA,
} from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { decodePrimitive, parseGlb } from './blockglb';
import { compileTestWorld } from '../support/world';
import { compileShowcaseWorld } from '../support/showworld';
import { parseGlbJson, sha256 } from '../support/worldgltf';
import { SURFACE_CLASSES } from '../../../../library/sdk/spec/surface';
import { WORLD_SURFACE_LAYERS } from '../../src/export/targets/gltf/world/worldSurfaceLayers';

const assertExhaustiveStrata = (): void => {
  assert.deepEqual(Object.keys(TERRAIN_SURFACE_STRATA).sort(), [...TERRAIN_ATLAS_TILES].sort());
  assert.equal(STRATA_MID_DEPTH, 3);
  for (const tile of TERRAIN_ATLAS_TILES) {
    assert.ok(!tile.endsWith('_lip'), `forbidden *_lip tile in TERRAIN_ATLAS_TILES: ${tile}`);
    assert.equal(
      TERRAIN_SURFACE_STRATA[tile].topCap,
      tile,
      `6-face invariant: TERRAIN_SURFACE_STRATA.${tile}.topCap must equal ${tile}`,
    );
  }
  assert.equal(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'beach_sand');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'terracotta');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_rock');
  assert.notEqual(TERRAIN_SURFACE_STRATA.beach_sand.midLayer, 'alpine_cliff');
  assert.equal(TERRAIN_SURFACE_STRATA.terracotta.midLayer, 'terracotta');
  assert.equal(
    (PROP_SURFACE_ROLES as readonly string[]).includes('prop_bark_top'),
    false,
    'prop_bark_top must not exist in PROP_SURFACE_ROLES',
  );
  assert.ok(
    resolvePropBundle('village_bench', loadShowcasePropModelsCached()).solid.positions.length > 0,
  );
  const matExtras = (
    buildTerrainPbrMaterial(1).extras as {
      ashfoxTerrainArray: {
        cols: number;
        rows: number;
        tilePx: number;
        layerCount: number;
      };
    }
  ).ashfoxTerrainArray;
  assert.ok(matExtras.layerCount > 0);
};

const assertGreedyUvTransform = (): void => {
  const flat = compileTestWorld(
    parseWorldSource(
      `ashfox 1\nworld greedy_uv_tx {\n  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }\n  region pad { landform = continent; at = (0, 0); radius = 128; elevation = 8; climate = temperate; blend = 0; }\n}`,
      'greedy_uv_tx.ashfox',
    ),
  );
  const bytes = buildWorldGltfBundle(flat).chunks[0]!.glbBytes;
  const parsed = parseGlb(bytes);
  const terrainNode = parsed.doc.nodes.find((n) => n.mesh === 0)!;
  const decoded = decodePrimitive(parsed.doc, parsed.bin, terrainNode, 0);
  let [maxU, maxV] = [0, 0];
  for (let i = 0; i < decoded.uvs.length; i += 2) {
    maxU = Math.max(maxU, decoded.uvs[i]!);
    maxV = Math.max(maxV, decoded.uvs[i + 1]!);
  }
  assert.ok(
    maxU >= 16 && maxV >= 16,
    `expected >=16m decoded UVs on greedy pad, got (${maxU}, ${maxV})`,
  );
  const matIdx = parsed.doc.meshes[0]!.primitives[0]!.material!;
  const jsonLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    12,
    true,
  );
  const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))) as {
    materials: {
      extras?: { ashfoxTerrainArray?: { uvScale: number } };
      pbrMetallicRoughness?: {
        baseColorTexture?: { extensions?: { KHR_texture_transform?: unknown } };
      };
      occlusionTexture?: {
        extensions?: { KHR_texture_transform?: unknown };
        texCoord?: number;
      };
    }[];
    accessors: { componentType: number; normalized?: boolean }[];
  };
  const uvAccIdx = parsed.doc.meshes[0]!.primitives[0]!.attributes.TEXCOORD_0!;
  assert.equal(gltf.accessors[uvAccIdx]?.componentType, 5123, 'greedy terrain UV uses UINT16');
  const mat = gltf.materials[matIdx]!;
  const terrainMats = (parsed.doc.materials ?? []).filter((m) =>
    (m.name ?? '').startsWith('world_voxel_terrain_pbr'),
  );
  assert.equal(terrainMats.length, 1, 'canonical 1/256m terrain material has 0 clones');
  const uvTx = mat.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform as
    { scale?: readonly number[]; offset?: readonly number[] } | undefined;
  assert.deepEqual(uvTx?.scale, [0, 0], 'standard glTF uses a single neutral texel');
  assert.equal(mat.extras?.ashfoxTerrainArray?.uvScale, 1 / 256, 'canonical array UV scale');
  assert.equal(mat.occlusionTexture?.extensions?.KHR_texture_transform, undefined);
};

assertExhaustiveStrata();
assertGreedyUvTransform();

const assertSurfaceLayers = (): void => {
  const layers = WORLD_SURFACE_LAYERS;
  assert.equal(layers.length, ATLAS_SLOT_COUNT);
  assert.ok(Object.isFrozen(layers));
  for (const layer of layers) {
    assert.ok(Object.isFrozen(layer));
    assert.equal(layer.weatheringClass, SURFACE_CLASSES[layer.surfaceClass].weatheringClass);
    assert.ok(layer.connectClass >= 0 && layer.connectClass <= 15);
    assert.ok(layer.borderLayer >= -1 && layer.borderLayer < layers.length);
  }
  for (const tile of [
    'arch_oak_planks',
    'arch_spruce_planks',
    'arch_dark_oak_planks',
    'prop_wood_plank',
    'bridge_timber',
    'arch_glass',
    'arch_window_glow',
    'arch_neon_cyan',
    'arch_corrugated_steel',
    'asphalt_lane_dashed',
    'asphalt_crosswalk',
    'grass_side',
    'alpine_cliff_b',
  ]) {
    assert.equal(layers[resolveAnyTileLayer(tile)]?.variation, 'none', tile);
  }
  const curb = resolveAnyTileLayer('curb_stone');
  assert.equal(layers[resolveAnyTileLayer('asphalt_road')]?.borderLayer, curb);
  assert.equal(layers[resolveAnyTileLayer('grass_top_tropical')]?.surfaceClass, 'foliage');
  // The structure alias "terracotta" must not overwrite the distinct terrain slot.
  assert.equal(layers[atlasSlotIndex('terracotta')]?.surfaceClass, 'soil');
  assert.equal(layers[resolveAnyTileLayer('arch_terracotta')]?.surfaceClass, 'ceramic_tile');
};

const compileSurfaceChunk = (id: string): Uint8Array => {
  const world = compileShowcaseWorld(id);
  const center = Math.floor(world.heightfield.chunksPerAxis / 2);
  return buildWorldChunkArtifact(world, center, center).glbBytes;
};

const assertShowcaseSurfaceTable = (id: string): void => {
  const first = compileSurfaceChunk(id);
  const json = parseGlbJson(first) as {
    materials: {
      extras?: {
        ashfoxTerrainArray?: {
          layerCount: number;
          pomDepthM: readonly number[];
          layers: typeof WORLD_SURFACE_LAYERS;
        };
      };
    }[];
  };
  const tables = json.materials.flatMap((m) =>
    m.extras?.ashfoxTerrainArray ? [m.extras.ashfoxTerrainArray] : [],
  );
  assert.equal(tables.length, 1, `${id}: one terrain material owns the table`);
  const table = tables[0]!;
  assert.equal(table.layers.length, table.layerCount);
  assert.equal(table.layerCount, ATLAS_SLOT_COUNT);
  assert.deepEqual(table.layers, WORLD_SURFACE_LAYERS);
  assert.deepEqual(table.pomDepthM, ATLAS_POM_DEPTH_M);
  assert.equal(sha256(first), sha256(compileSurfaceChunk(id)), `${id}: deterministic GLB`);
};

assertSurfaceLayers();
for (const world of [
  'thornhold_basin',
  'aethelgard_openworld',
  'frostspire_basin',
  'metro_crossing',
]) {
  assertShowcaseSurfaceTable(world);
}
