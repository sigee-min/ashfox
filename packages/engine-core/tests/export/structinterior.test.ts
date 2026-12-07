import assert from 'node:assert/strict';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  compileWorld,
  parseStructureSource,
  parseWorldSource,
} from '../../src';
import { structureFrameOffset } from '../../src/compiler/structure/meta/frame';
import {
  describeBlockState,
  isInteriorVoxelDescriptor,
} from '../../src/compiler/structure/tiles/blocks';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import {
  getLayerLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import type {
  WorldCompiledParcel,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../../src/compiler/world/contract';
import { placementWorldPoint } from '../../src/compiler/world/footprint';
import type {
  PlannedPlacementEntry,
  StreetEdge,
  VillageTerrainEnv,
} from '../../src/compiler/world/village/contract';
import { infillVillageParcels } from '../../src/compiler/world/village/lots';
import type { WorldSettlementSpec } from '../../src/project/world/contract';
import { compileShowcaseCoreCached } from '../support/showcasecache';

const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: { numErrors: number; numWarnings: number; messages: unknown[] };
  }>;
};

interface ParsedGlb {
  readonly nodes: readonly {
    readonly name?: string;
    readonly mesh?: number;
    readonly children?: readonly number[];
    readonly extras?: {
      readonly ashfoxRole?: string;
      readonly cullDistanceM?: number;
      readonly castShadowInWorld?: boolean;
    };
    readonly extensions?: { readonly EXT_mesh_gpu_instancing?: unknown };
  }[];
  readonly meshes: readonly {
    readonly name?: string;
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices?: number;
    }[];
  }[];
  readonly accessors: readonly { readonly count: number }[];
}

const parseGlb = (glb: Uint8Array): ParsedGlb => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  return JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + dv.getUint32(12, true))),
  ) as ParsedGlb;
};

const meshVertCount = (doc: ParsedGlb, meshIdx: number | undefined): number => {
  if (meshIdx === undefined) return 0;
  return (doc.meshes[meshIdx]?.primitives ?? []).reduce(
    (sum, p) => sum + (doc.accessors[p.attributes.POSITION!]?.count ?? 0),
    0,
  );
};

const makeTestVolume = (
  originX: number,
  originZ: number,
  n: number,
  minY: number,
  height: number,
): ChunkVoxelVolume => {
  const stride = n + 2;
  const wordsY = Math.ceil(height / 32);
  return {
    originX,
    originZ,
    n,
    stride,
    stepM: 1,
    stepY: 1,
    minY,
    height,
    wordsY,
    layers: new Uint8Array(stride * stride * height),
    opaqueBits: new Uint32Array(stride * stride * wordsY),
    skyLight: new Uint8Array(stride * stride * height),
    wetCol: new Uint8Array(stride * stride),
    colTops: new Int32Array(stride * stride),
    subVoxels: [],
    subMap: new Map(),
    overhangColliders: [],
  };
};

const testOrthogonalShellAndLosslessInteriorSplit = async (): Promise<void> => {
  const compiled = compileShowcaseCoreCached();
  const uniqueModel = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'palisade_wall',
  );
  const repeatModel = compiled.products.find(
    (p) => p.kind === 'model' && p.entry.entryName === 'wall_lantern',
  );
  assert.ok(uniqueModel?.kind === 'model' && repeatModel?.kind === 'model');

  const src = `ashfox 1
structure cozy_hall {
  size = (9b, 6b, 9b);
  palette {
    wall = "minecraft:stone_bricks";
    floor = "minecraft:oak_planks";
    door = "minecraft:iron_door[facing=south,half=lower,hinge=left,open=false]";
    shutter = "minecraft:spruce_trapdoor[facing=south,half=bottom,open=true]";
    bed = "minecraft:red_bed[facing=north,part=foot]";
    chest = "minecraft:chest[facing=south]";
    furnace = "minecraft:furnace[facing=south,lit=true]";
    anvil = "minecraft:anvil[facing=east]";
    torch = "minecraft:torch";
    carpet = "minecraft:red_carpet";
    bookshelf = "minecraft:bookshelf";
  }
  box { from = (0b, 0b, 0b); to = (8b, 0b, 8b); block = floor; }
  box { from = (0b, 1b, 0b); to = (8b, 4b, 0b); block = wall; }
  box { from = (0b, 1b, 8b); to = (8b, 4b, 8b); block = wall; }
  box { from = (0b, 1b, 1b); to = (0b, 4b, 7b); block = wall; }
  box { from = (8b, 1b, 1b); to = (8b, 4b, 7b); block = wall; }
  box { from = (0b, 5b, 0b); to = (8b, 5b, 8b); block = wall; }
  set { at = (4b, 1b, 8b); block = door; }
  set { at = (2b, 2b, 8b); block = shutter; }
  set { at = (2b, 1b, 2b); block = bed; }
  set { at = (4b, 1b, 2b); block = chest; }
  set { at = (6b, 1b, 2b); block = furnace; }
  set { at = (2b, 1b, 4b); block = anvil; }
  set { at = (4b, 1b, 4b); block = carpet; }
  set { at = (6b, 1b, 4b); block = bookshelf; }
  set { at = (4b, 2b, 1b); block = torch; }
}`;
  const base = compileStructureUnits(
    'cozy_hall.ashfox',
    new Map([['cozy_hall.ashfox', parseStructureSource(src, 'cozy_hall.ashfox')]]),
    {},
    (_o, spec) => spec,
  );
  const shellBatches = base.bakedMesh.batches.filter((b) => b.role !== 'interior');
  const intBatches = base.bakedMesh.batches.filter((b) => b.role === 'interior');
  assert.ok(shellBatches.length > 0, 'shell batches emitted');
  assert.ok(intBatches.length > 0, 'interior furniture/torch voxel batches emitted separately');
  assert.ok(
    intBatches.every((b) => b.colors.length === b.positions.length),
    'interior batches preserve linear COLOR_0 vertex colors',
  );

  // Add both a count===1 unique custom prop and count===2 instanced custom props
  const withProps: typeof base = {
    ...base,
    customModels: { main_chest: uniqueModel.model, lamp: repeatModel.model },
    bakedMesh: {
      ...base.bakedMesh,
      instances: [
        { assetKey: 'main_chest', translation: [0, 1, 0], rotation: 0 },
        { assetKey: 'lamp', translation: [-2, 2, -2], rotation: 0 },
        { assetKey: 'lamp', translation: [2, 2, -2], rotation: 180 },
      ],
    },
  };
  const glbBase = buildStructureGlbBytes(base);
  const glbProps = buildStructureGlbBytes(withProps);
  const docBase = parseGlb(glbBase);
  const docProps = parseGlb(glbProps);

  const shellNodeBase = docBase.nodes.find((n) => n.name === 'cozy_hall_mesh');
  const shellNodeProps = docProps.nodes.find((n) => n.name === 'cozy_hall_mesh');
  assert.ok(shellNodeBase && shellNodeProps);
  assert.equal(
    meshVertCount(docProps, shellNodeProps.mesh),
    meshVertCount(docBase, shellNodeBase.mesh),
    'count===1 unique custom prop must NOT merge into exterior shell *_mesh',
  );

  const intGroup = docProps.nodes.find((n) => n.name === 'cozy_hall_interior_props');
  assert.ok(intGroup, 'structure exports *_interior_props container');
  assert.equal(intGroup.extras?.ashfoxRole, 'interior_props');
  assert.equal(intGroup.extras?.cullDistanceM, 64);
  assert.equal(intGroup.extras?.castShadowInWorld, false);

  const intChildren = (intGroup.children ?? []).map((idx) => docProps.nodes[idx]!);
  assert.ok(
    !intChildren.some((c) => c.name === 'cozy_hall_mesh'),
    'exterior shell never duplicated inside *_interior_props',
  );
  const intMeshBase = docBase.nodes.find((n) => n.name === 'cozy_hall_interior_mesh');
  const intMeshProps = intChildren.find((c) => c.name === 'cozy_hall_interior_mesh');
  assert.ok(
    intMeshBase && intMeshProps,
    'interior voxel + unique prop mesh lives inside *_interior_props',
  );
  assert.ok(
    meshVertCount(docProps, intMeshProps.mesh) > meshVertCount(docBase, intMeshBase.mesh),
    'count===1 unique custom prop bakes into *_interior_mesh inside *_interior_props',
  );
  assert.ok(
    docProps.meshes[intMeshProps.mesh!]!.primitives.some((p) => p.attributes.COLOR_0 !== undefined),
    'interior mesh preserves COLOR_0 vertex colors',
  );
  assert.ok(
    intChildren.some((c) => c.extensions?.EXT_mesh_gpu_instancing !== undefined),
    'count>=2 instanced custom props stay inside *_interior_props',
  );
  const rep = await validator.validateBytes(glbProps);
  assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues.messages));
  assert.equal(rep.issues.numWarnings, 0, JSON.stringify(rep.issues.messages));

  // Verify worldArchBlocks skips interior blocks (beds, chests, torches, anvils, furnaces) and preserves doors/shutters
  assert.equal(isInteriorVoxelDescriptor(describeBlockState('minecraft:torch')), true);
  assert.equal(isInteriorVoxelDescriptor(describeBlockState('minecraft:red_bed')), true);
  assert.equal(isInteriorVoxelDescriptor(describeBlockState('minecraft:spruce_trapdoor')), false);
  const file = 'shell_probe.ashfox';
  const source = parseWorldSource(
    `ashfox 1
world shell_probe {
  import "./cozy_hall.ashfox" as cozy_hall;
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 17; }
  region valley { landform = continent; at = (0, 0); radius = 62; elevation = 40; climate = temperate; }
  settlement test_hamlet {
    at = (0, 0); radius = 16; center = none; infill = false; dressing = low;
    buildings { cozy_hall as hall_1 { at = (0, 0); facing = south; } }
  }
}`,
    file,
  );
  const world = compileWorld(source, {
    structures: new Map([['cozy_hall', { id: base.id, size: base.grid.size, grid: base.grid }]]),
    file,
  });
  const placement = world.settlements[0]!.placements[0]!;
  const vol = makeTestVolume(-16, -16, 32, Math.floor(placement.position[1]), 12);
  stampWorldArchBlocks(vol, world);
  const [ox, oy, oz] = structureFrameOffset(base.grid);
  const layerAt = (x: number, y: number, z: number) => {
    const [wx, wy, wz] = placementWorldPoint(placement, [x + ox + 0.5, y + oy, z + oz + 0.5]);
    return getLayerLocal(
      vol,
      Math.floor(wx - vol.originX),
      Math.floor(wy - vol.minY),
      Math.floor(wz - vol.originZ),
    );
  };
  assert.equal(
    layerAt(0, 1, 0),
    resolveAnyTileLayer(describeBlockState('minecraft:stone_bricks').side),
    'shell wall stamped into ChunkVoxelVolume with stone_bricks layer',
  );
  assert.equal(layerAt(2, 1, 2), -1, 'bed cleared from ChunkVoxelVolume shell');
  assert.equal(layerAt(4, 2, 1), -1, 'torch cleared from ChunkVoxelVolume shell');
  // Iron door & spruce shutter sub-voxels preserve distinct layers
  const doorSub = vol.subVoxels.find((sv) => sv.kind === 'door');
  const trapSub = vol.subVoxels.find((sv) => sv.kind === 'trapdoor');
  assert.ok(doorSub && trapSub, 'door and shutter sub-voxels emitted');
  assert.notEqual(
    doorSub.layer,
    trapSub.layer,
    'iron door and spruce shutter keep distinct layers',
  );
};

const testShowcaseInteriorsInGlb = async (): Promise<void> => {
  const compiled = compileShowcaseCoreCached();
  for (const name of [
    'tavern',
    'blacksmith',
    'stone_chapel',
    'watchtower',
    'thatch_cottage',
    'timber_house',
    'hay_barn',
    'dungeon_gate',
    'mercenary_camp',
  ]) {
    const entry = compiled.products.find(
      (p) => p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(entry?.kind === 'structure', `missing showcase structure ${name}`);
    const glb = buildStructureGlbBytes(entry.structure);
    const doc = parseGlb(glb);
    const intGroup = doc.nodes.find((n) => n.name === `${name}_interior_props`);
    assert.ok(intGroup, `${name} exports ${name}_interior_props`);
    assert.equal(intGroup.extras?.cullDistanceM, 64);
    const intMesh = (intGroup.children ?? [])
      .map((i) => doc.nodes[i])
      .find((n) => n?.name === `${name}_interior_mesh`);
    assert.ok(
      intMesh && meshVertCount(doc, intMesh.mesh) > 1000,
      `${name} interior mesh preserves rich 1/16 sub-voxel + furniture geometry`,
    );
    const rep = await validator.validateBytes(glb);
    assert.equal(rep.issues.numErrors, 0, `${name} errors: ${JSON.stringify(rep.issues.messages)}`);
    assert.equal(
      rep.issues.numWarnings,
      0,
      `${name} warnings: ${JSON.stringify(rep.issues.messages)}`,
    );
  }
};

const makeFlatVillageEnv = (elevation: number): VillageTerrainEnv => {
  const gridSize = 65;
  const count = gridSize * gridSize;
  const heights = new Float32Array(count).fill(elevation);
  return {
    heights,
    baseHeights: new Float32Array(heights),
    riverMask: new Float32Array(count),
    waterLevel: new Float32Array(count).fill(-10),
    lockedPads: new Uint8Array(count),
    roadMask: new Float32Array(count),
    roadSurface: new Uint8Array(count),
    gridSize,
    size: 64,
    cellSize: 1,
    seaLevel: 0,
  };
};

const testInfillCatalogKeyAndSubterraneanShift = (): void => {
  const ref: WorldStructureRef = {
    id: 'thatch_cottage',
    size: [6, 6, 6],
    subterraneanVolumes: [{ id: 'cellar_0', min: [-2, -4, -2], max: [2, 0, 2] }],
    subterraneanSockets: [{ id: 'cellar_door', position: [0, -3, 2], normal: [0, 0, 1] }],
  };
  const parcel: WorldCompiledParcel = {
    id: 'p_alias_0',
    blockId: 'blk_0',
    boundary: [
      [-6, 11],
      [6, 11],
      [6, 19],
      [-6, 19],
    ],
    center: [0, 15],
    frontageEdge: [
      [-6, 11],
      [6, 11],
    ],
    streetFacingDeg: 180,
    width: 12,
    depth: 8,
    elevation: 12,
    districtRole: 'artisan_residential',
    parcelKind: 'urban_row',
    tierHint: 1,
  };
  const spec: WorldSettlementSpec = {
    name: 'alias_hamlet',
    at: [0, 0],
    radius: 30,
    safeZone: 30,
    flatten: { blend: 2, elevation: 12 },
    buildings: [],
  };
  const streetEdge: StreetEdge = {
    id: 'st_0',
    fromId: 'n0',
    toId: 'n1',
    rank: 'secondary',
    width: 3,
    points: [
      [-16, 10],
      [0, 10],
      [16, 10],
    ],
    surface: 1,
    isStepped: false,
  };
  const entries: PlannedPlacementEntry[] = [];
  infillVillageParcels({
    spec,
    structures: new Map([['custom_cottage_alias', ref]]) as WorldStructureCatalog,
    parcels: [parcel],
    entries,
    plazaCenter: [0, 0],
    plazaRadius: 6,
    edges: [streetEdge],
    perimeter: [],
    fortified: false,
    env: makeFlatVillageEnv(10),
    priorPlacements: [],
    keepouts: [],
    corridors: [],
  });
  assert.equal(entries.length, 1, 'infill places aliased cottage into parcel');
  const p = entries[0]!.placement;
  assert.equal(p.structure, 'custom_cottage_alias', 'preserves catalog import key over ref.id');
  assert.equal(p.padElevation, 10, 'padElevation clamped from 12 down to street elevation 10');
  assert.equal(p.position[1], 10, 'placement Y shifted to clamped elevation');
  assert.equal(p.subterraneanVolumes?.[0]?.minY, 6, 'basement minY shifted by dy = -2');
  assert.equal(p.subterraneanVolumes?.[0]?.maxY, 10, 'basement maxY shifted by dy = -2');
  assert.equal(p.subterraneanSockets?.[0]?.position[1], 7, 'socket Y shifted by dy = -2');
};

const main = async (): Promise<void> => {
  await testOrthogonalShellAndLosslessInteriorSplit();
  await testShowcaseInteriorsInGlb();
  testInfillCatalogKeyAndSubterraneanShift();
  console.log('structure lossless interior split tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
