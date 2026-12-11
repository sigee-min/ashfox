import { testWorldAmbience, testWorldAmbient } from './look';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { WORLD_ATMO_TUNING } from '../../../../library/sdk/spec/atmo';
import {
  type AshfoxWorldNightLight,
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from '../../../../library/sdk/three/adapters/v185';
import { MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { collectInteriorLights } from '../../src/compiler/structure/meta/interiorLights';
import type { PlayableInteriorHook } from '../../src/compiler/structure/interior/contract';
import { isTreeAsset } from '../../src/compiler/world/treeCatalog';
import type { WorldPlacementFacing, WorldProduct } from '../../src/compiler/world/contract';
import { alignPlacementCenter, placementWorldPoint } from '../../src/compiler/world/footprint';
import { compileLivingWorldState } from '../../src/compiler/world/worldState';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { emitChunkArchTrims } from '../../src/export/targets/gltf/world/worldArchTrims';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { buildWorldWindowMaterial } from '../../src/export/targets/gltf/world/worldChunk';
import { getLayerLocal, setVoxelLocal } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook } from './look';
import { loadShowcasePropModelsCached } from './propbundle';

const root = resolve(__dirname, '../../../..');
const readSource = (file: string): string | undefined => {
  try {
    return readFileSync(resolve(root, file), 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return undefined;
  }
};

interface ChunkLightingHeader {
  readonly accessors: readonly {
    readonly componentType: number;
    readonly normalized?: boolean;
  }[];
  readonly meshes: readonly {
    readonly extras?: {
      readonly ashfoxTrimCount?: number;
      readonly ashfoxRole?: string;
    };
    readonly primitives: readonly {
      readonly attributes: {
        readonly TEXCOORD_0?: number;
        readonly TEXCOORD_1?: number;
      };
    }[];
  }[];
  readonly materials: readonly {
    readonly name?: string;
    readonly alphaMode?: string;
    readonly pbrMetallicRoughness: {
      readonly baseColorFactor?: readonly number[];
    };
    readonly extras?: { readonly ashfoxWindowGlow?: readonly number[] };
  }[];
}

const testShowcaseChunkLighting = (product: WorldProduct): void => {
  const { chunksPerAxis } = product.heightfield;
  let trims = 0;
  let near = 0;
  let far = 0;
  for (let z = 0; z < chunksPerAxis; z += 1) {
    for (let x = 0; x < chunksPerAxis; x += 1) {
      const chunk = buildWorldChunkArtifact(product, x, z);
      const label = `${product.id} ${chunk.glbPath}`;
      assert.ok(
        chunk.glbBytes.length <= MAX_CHUNK_GLB_BYTES,
        `${label} bytes: ${chunk.glbBytes.length}`,
      );
      const bytes = Buffer.from(chunk.glbBytes);
      const doc = JSON.parse(
        bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)),
      ) as ChunkLightingHeader;
      for (const mesh of doc.meshes) {
        trims += mesh.extras?.ashfoxTrimCount ?? 0;
        if (mesh.extras?.ashfoxRole !== 'terrain') continue;
        for (const { attributes } of mesh.primitives) {
          const uv = doc.accessors[attributes.TEXCOORD_0!];
          assert.equal(uv?.componentType, 5123, label);
          assert.ok(!uv.normalized, `${label}: terrain UVs must use the 1/256 fixed-point scale`);
          assert.ok(doc.accessors[attributes.TEXCOORD_1!]?.normalized, label);
        }
      }
      for (const material of doc.materials) {
        if (material.name === 'world_window_glass') {
          assert.equal(material.alphaMode, 'BLEND', label);
          const alpha = material.pbrMetallicRoughness.baseColorFactor?.[3] ?? 1;
          assert.ok(alpha > 0 && alpha < 1, label);
          near += 1;
        }
        if (material.name === 'world_window_distant') {
          assert.ok((material.extras?.ashfoxWindowGlow?.[0] ?? 0) > 0.5, label);
          far += 1;
        }
      }
    }
  }
  assert.ok(trims && near && far, `${product.id}: trims=${trims} near=${near} far=${far}`);
};

const testPlacementAlignment = (product: WorldProduct): void => {
  const settlement = product.settlements.find((entry) =>
    entry.placements.some((p) => p.structure === 'tavern'),
  )!;
  const template = settlement.placements.find((p) => p.structure === 'tavern')!;
  const bounds = { minX: -64, maxX: 64, minZ: -64, maxZ: 64 };
  const forFacing = (facingDeg: WorldPlacementFacing) => {
    const [x, z] = alignPlacementCenter([0, 0], template.footprint, facingDeg, -64);
    const placement = { ...template, position: [x, 0, z] as const, facingDeg };
    const world = {
      ...product,
      settlements: [{ ...settlement, placements: [placement] }],
    };
    const mesh = createTerrainMeshBuffers();
    emitChunkArchTrims(world, mesh, createTerrainMeshBuffers(), bounds);
    assert.ok(mesh.positions.length > 100);
    return { placement, points: mesh.positions };
  };
  const baseline = forFacing(0);
  for (const facing of [90, 180, 270] as const) {
    const rotated = forFacing(facing);
    const inverse = {
      position: [0, 0, 0] as const,
      facingDeg: (360 - facing) % 360,
    };
    const identity = { position: [0, 0, 0] as const, facingDeg: 0 };
    const canonical = ({ placement, points }: typeof baseline, frame: typeof inverse) => {
      const [dx, dy, dz] = placement.position;
      const set = new Set<string>();
      for (let i = 0; i < points.length; i += 3) {
        const pos = placementWorldPoint(frame, [
          points[i]! - dx,
          points[i + 1]! - dy,
          points[i + 2]! - dz,
        ]);
        set.add(pos.map((v) => v.toFixed(8)).join(','));
      }
      return set;
    };
    assert.deepEqual(
      canonical(rotated, inverse),
      canonical(baseline, identity),
      `trim facing ${facing}`,
    );
  }
};

const testCompiledLights = (product: WorldProduct): void => {
  const settlement = product.settlements.find((entry) =>
    entry.placements.some((p) => p.structure === 'tavern'),
  )!;
  const placement = settlement.placements.find((p) => p.structure === 'tavern')!;
  const grid = product.structures?.tavern?.grid;
  assert.ok(grid?.interiors?.length);
  const room = grid.interiors[0]!;
  const authoredColors = ['#e36f42', '#74adee', '#eee0b9'] as const;
  const hooks: PlayableInteriorHook[] = ['hearth', 'pendant', 'candle'].map((fixture, n) => ({
    kind: 'toggle_light',
    id: fixture,
    light_id: `${room.room_id}:${fixture}`,
    position: [n + 1, 4, 2],
    color: authoredColors[n]!,
    default_on: true,
  }));
  const [key, fill, accent] = collectInteriorLights(
    {
      ...grid,
      interiors: [{ ...room, playable_meta: { ...room.playable_meta, hooks } }],
    },
    [],
  );
  assert.ok(key!.radius > fill!.radius && fill!.radius > accent!.radius);
  assert.ok(key!.intensity > fill!.intensity && fill!.intensity > accent!.intensity);
  assert.deepEqual([key!.color, fill!.color, accent!.color], authoredColors);
  const compiled = collectInteriorLights(grid, []);
  assert.ok(
    compiled.some((light) => light.intensity === fill!.intensity),
    'actual pendant classification',
  );
  for (const fixture of compiled) {
    const id = `${settlement.name}/${placement.alias}/${fixture.id}`;
    const worldLight = product.worldState.interiorLights?.find((light) => light.id === id);
    assert.deepEqual(worldLight?.position, placementWorldPoint(placement, fixture.position));
    const { min, max } = worldLight!.enclosure!;
    assert.ok(
      worldLight!.position.every((v, axis) => v >= min[axis]! - 0.01 && v <= max[axis]! + 0.01),
      `${id} sits inside the room or shell a viewer must stand in for its reserved slot`,
    );
  }
  assert.ok(product.worldState.sunShafts?.length);
  assert.ok(product.worldState.nightLights.every((light) => light.sourceKind !== 'building'));
};

const testThreeLightBudget = (): void => {
  const root = new THREE.Group();
  const camera = new THREE.PerspectiveCamera();
  const fixture = (x: number): AshfoxWorldNightLight => ({
    id: String(x),
    sourceKind: 'building',
    fixture: 'interior',
    position: [x, 0, 0],
    color: '#ffab54',
    radius: 20,
    intensity: 40,
    shadow: true,
    flicker: 0.07,
  });
  const lantern = { ...fixture(51), flicker: 0 };
  const lighting = createWorldLighting(
    root,
    {
      defaultStage: 'noon',
      timeStages: [],
      weatherPresets: [],
      interiorLights: Array.from({ length: 12 }, (_, i) => fixture(i + 1)),
      nightLights: [lantern],
    },
    { maxLights: 8 },
  );
  const points = () =>
    root
      .getObjectsByProperty('type', 'PointLight')
      .filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight && obj.visible);
  lighting.update(camera, 1 / 60);
  assert.deepEqual(
    points().map((point) => point.position.x),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(points().filter((point) => point.castShadow).length, 1);
  camera.position.x = 50;
  lighting.update(camera, 1);
  lighting.update(camera, 1);
  assert.equal(
    points().filter((point) => point.position.x === 51).length,
    0,
    'outdoor light sleeps during daylight',
  );
  const material = new THREE.MeshStandardMaterial();
  material.userData.ashfoxWindowGlow = [0.85, 0.3, 0.08];
  const window = new THREE.Mesh(new THREE.BufferGeometry(), material);
  lighting.bindWindows(window);
  assert.equal(window.material.emissive.r, 0);
  lighting.setStage('night');
  lighting.update(camera, 1);
  const outdoor = points().filter((point) => point.position.x === 51);
  assert.equal(outdoor.length, 1, 'the outdoor lantern wakes at night');
  // The rural night grade intentionally reduces outdoor power; settle without flicker
  // to check the canonical intensity exactly instead of keeping the old brightness floor.
  lighting.update(camera, 10);
  const tuning = WORLD_ATMO_TUNING;
  assert.equal(
    outdoor[0]!.intensity,
    lantern.intensity * tuning.outdoorLightGain * tuning.outdoorNightLevel,
  );
  assert.ok(outdoor[0]!.decay < 1.6, 'night lanterns use soft wide decay for warm facade wash');
  assert.ok(outdoor[0]!.distance > 20, 'outdoor night lights expand fill radius smoothly');
  assert.equal(window.material.emissive.r, 0.85);
  assert.equal(material.emissive.r, 0, 'shared template state stays independent');
  lighting.dispose();
  assert.equal(points().length, 0);
  window.geometry.dispose();
  material.dispose();
};

const testSkyAccessPreservesShader = (skyFirst: boolean): void => {
  const scene = new THREE.Scene();
  const world = new THREE.Group();
  const pixels = Uint8Array.of(20, 40, 60, 255, 80, 100, 120, 255);
  const atlas = new THREE.DataTexture(pixels, 2, 1);
  const material = new THREE.MeshStandardMaterial({ map: atlas });
  material.userData.ashfoxTerrainArray = {
    cols: 2,
    tilePx: 1,
    pomDepthM: [0.03, 0.03],
    layerCount: 2,
  };
  const exposed = new THREE.Mesh(new THREE.BoxGeometry(), material);
  const sheltered = new THREE.Mesh(new THREE.BoxGeometry(), material);
  sheltered.geometry.setAttribute('_sky_access', new THREE.Float32BufferAttribute([0], 1));
  world.add(...(skyFirst ? [sheltered, exposed] : [exposed, sheltered]));
  const atmo = createAshfoxWorldAtmosphere(scene);
  let arrayTexture: THREE.DataArrayTexture | undefined;
  try {
    atmo.attach(world);
    assert.notEqual(exposed.material, sheltered.material);
    assert.equal(exposed.material.defines?.ASHFOX_HAS_SKY_ACCESS, undefined);
    assert.equal(sheltered.material.defines?.ASHFOX_HAS_SKY_ACCESS, 1);
    for (const mesh of [exposed, sheltered]) {
      assert.match(mesh.material.customProgramCacheKey(), /terrainArr/);
      const shader = {
        uniforms: {},
        vertexShader: '',
        fragmentShader: '',
      } as Parameters<THREE.Material['onBeforeCompile']>[0];
      mesh.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      const bound = shader.uniforms.uAshfoxTerrainBaseArr?.value;
      assert.ok(bound instanceof THREE.DataArrayTexture);
      arrayTexture ??= bound;
      assert.equal(bound, arrayTexture);
      assert.equal(bound.colorSpace, THREE.SRGBColorSpace);
      assert.equal(bound.wrapS, THREE.RepeatWrapping);
      assert.equal(bound.wrapT, THREE.RepeatWrapping);
      assert.equal(bound.image.depth, 2);
      assert.deepEqual(bound.image.data, pixels);
    }
  } finally {
    atmo.dispose();
    arrayTexture?.dispose();
    atlas.dispose();
    exposed.material.dispose();
    exposed.geometry.dispose();
    sheltered.material.dispose();
    sheltered.geometry.dispose();
  }
};

const testPoiLights = (product: WorldProduct): void => {
  const emitting = ['wall_lantern', 'siege_brazier', 'torch', 'fireplace', 'watch_beacon'];
  const decorative = ['war_banner', 'goblin_war_totem', 'town_signpost', 'alarm_bell'];
  const pois = [...emitting, ...decorative].map((asset) => ({
    name: asset,
    asset,
    position: [0, 0, 0] as const,
    facingDeg: 0,
    scale: 1,
  }));
  const { worldState: state } = compileLivingWorldState(
    product.look,
    testWorldAmbient('lights.ashfox'),
    testWorldAmbience('lights.ashfox'),
    { heightfield: product.heightfield, settlements: [], bridges: [] },
    pois,
    [],
    [],
    {
      rivers: [],
      waterfalls: [],
      shoreMasks: { lakeMask: new Uint8Array(), oceanMask: new Uint8Array() },
      boulevards: [],
    },
  );
  assert.deepEqual(
    state.nightLights.map((light) => light.id),
    emitting.map((asset) => `light_poi_${asset}`),
  );
};

const testExpandedAtlasLayers = (product: WorldProduct): void => {
  const { size, chunkSize } = product.heightfield;
  for (const origin of [-size / 2, -size / 2 + chunkSize]) {
    const scratch = ensureChunkColumnScratch(null, 4);
    fillChunkColumnScratch(product, origin, origin, 1, 2, scratch);
    const volume = buildChunkVoxelVolume(product, scratch, origin, origin, 2, 1, 1, {
      minY: 0,
      maxY: 1,
    });
    for (const tile of ['arch_chiseled_stone', 'arch_glass']) {
      const layer = resolveAnyTileLayer(tile);
      assert.ok(layer > 63);
      setVoxelLocal(volume, 0, 0, 0, layer);
      assert.equal(getLayerLocal(volume, 0, 0, 0), layer, tile);
    }
  }
};

/** World-independent lighting checks: three.js light budget, sky shaders and atlas layers. */
export const assertLightingRuntime = (): void => {
  testThreeLightBudget();
  testSkyAccessPreservesShader(false);
  testSkyAccessPreservesShader(true);
  assert.ok(buildWorldWindowMaterial(false, 1).emissiveFactor![0] > 0.5);
  assert.notEqual(
    resolveAnyTileLayer('chiseled_stone_bricks'),
    resolveAnyTileLayer('stone_bricks'),
  );
  assert.notEqual(resolveAnyTileLayer('dark_oak_log_side'), resolveAnyTileLayer('spruce_log_side'));
};

/** One showcase world's chunk lighting; thornhold also carries the placement, POI and atlas checks. */
export const assertShowcaseWorldLighting = async (id: string): Promise<void> => {
  await waitForMeshoptEncoder();
  const file = `assets/worlds/${id}.ashfox`;
  const readShowcase = (logical: string) =>
    readSource(logical.startsWith('assets/') ? `showcase/${logical}` : logical);
  const source = parseWorldSource(readShowcase(file)!, file);
  const { structures, trees, naturalProps } = resolveWorldStructures(source, file, readShowcase);
  const product = compileWithStdLook(source, {
    structures,
    trees,
    naturalProps,
    models: loadShowcasePropModelsCached(),
    file,
  });
  // Chunk budgets are asserted with the imported tree catalog stamped (#344 regression).
  assert.ok(Object.keys(product.trees ?? {}).length > 0, `${id} compiles its tree species`);
  assert.ok(
    product.scatters.some((s) => isTreeAsset(s.asset)),
    `${id} stamps catalog trees`,
  );
  if (id === 'thornhold_basin') {
    testPoiLights(product);
    testExpandedAtlasLayers(product);
    testPlacementAlignment(product);
    testCompiledLights(product);
  }
  testShowcaseChunkLighting(product);
};
