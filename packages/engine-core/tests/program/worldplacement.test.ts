import { buildStructureGlbBytes } from '../../src';
import { parseGlb, chunkTerrainMesh } from './blockglb';
import { parseGlbJson } from '../support/worldgltf';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';

function checkHouseTextures(structure: ReturnType<typeof house>, world: WorldProduct) {
  const bytes = buildStructureGlbBytes(structure, { includeLods: false });
  const { doc, bin } = parseGlb(bytes);
  const images = (parseGlbJson(bytes) as { images: { bufferView: number }[] }).images.map(
    ({ bufferView }) => {
      const view = doc.bufferViews[bufferView]!;
      return decodePngBytesRgba(
        new Uint8Array(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0), view.byteLength),
      )!;
    },
  );
  const bundle = buildWorldGltfBundle(world);
  const glb = bundle.chunks[0]!.glbBytes;
  const mesh = chunkTerrainMesh(glb, 0, 0, 0);
  const layers = new Set<number>();
  for (let i = 1; i < mesh.uv1.length; i += 2) layers.add(Math.round(mesh.uv1[i]! * 255));
  const chunk = parseGlbJson(glb) as {
    images: { name: string; uri: string }[];
    materials: { extras?: { ashfoxTerrainArray?: { cols: number; tilePx: number } } }[];
  };
  const { cols, tilePx: n } = chunk.materials
    .map((m) => m.extras?.ashfoxTerrainArray)
    .find(Boolean)!;
  for (const name of ['terrain_base', 'terrain_normal', 'terrain_mr']) {
    const uri = chunk.images.find((i) => i.name === name)!.uri;
    const png = decodePngBytesRgba(bundle.textures.find((t) => t.path === 'chunks/' + uri)!.bytes)!;
    for (const id of ['ArchStoneBrickSurface', 'Block_oak_planks']) {
      const layer = bundle.surfaceIds.indexOf(id);
      assert.ok(layers.has(layer), id);
      const start = (Math.floor(layer / cols) * png.width + (layer % cols)) * n * 4;
      const rows = Array.from({ length: n }, (_, y) => {
        const offset = start + y * png.width * 4;
        const row = Buffer.from(png.rgba.subarray(offset, offset + n * 4));
        // ORMH alpha is normalized to the maximum relief in each standalone sheet.
        if (name === 'terrain_mr') for (let i = 3; i < row.length; i += 4) row[i] = 255;
        return row;
      });
      assert.ok(
        images.some((image) => {
          const pixels = Buffer.from(image.rgba);
          if (name === 'terrain_mr') for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
          for (
            let pos = pixels.indexOf(rows[0]!);
            pos >= 0;
            pos = pixels.indexOf(rows[0]!, pos + 4)
          ) {
            if (
              rows.every((row, y) =>
                row.equals(
                  pixels.subarray(pos + y * image.width * 4, pos + y * image.width * 4 + n * 4),
                ),
              )
            )
              return true;
          }
          return false;
        }),
        id + ' ' + name,
      );
    }
  }
}
import { testLayer } from '../support/atlas';
import { testSurfaces } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, parseWorldSource } from '../../src';
import { checkWorldChunkByteBudget, MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import {
  type WorldBoxCollider,
  type WorldCompiledPlacement,
  type WorldProduct,
  type WorldStructureRef,
  type WorldZ3VoxelBlock,
} from '../../src/compiler/world/contract';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';

import { packWorldBoxes } from '../../src/export/targets/gltf/world/worldBoxPacking';
import { getLayerWorld } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import {
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
  type WorldChunkArtifact,
} from '../../src/export/targets/gltf/world/worldGltf';
import { testWorldNaturalProps } from '../support/world';
import { compileWithStdLook } from '../support/look';

const house = (id: string, w: number, d: number) => {
  const file = `${id}.ashfox`;
  const unit = parseStructureSource(
    `ashfox 1
structure ${id} {
  size = (${w}b, 5b, ${d}b);
  palette {
    stone = "minecraft:stone_bricks";
    door = "minecraft:oak_door[facing=south,half=lower,hinge=left,open=false]";
  }
  floor main {
    y = 0b; height = 4b;
    room hall {
      from = (0b, 0b); size = (${w}b, ${d}b); kind = living;
      floor = stone; wall = stone; ceiling = stone;
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`,
    file,
  );
  return compileStructureUnits(
    testSurfaces,
    file,
    new Map([[file, unit]]),
    {},
    (_owner, spec) => spec,
  );
};

const sites = [
  ['south', 0, -45, -45],
  ['east', 90, 45, -45],
  ['north', 180, -45, 45],
  ['west', 270, 45, 45],
] as const;

const worldWith = (ref: WorldStructureRef, chunkSize = 64): WorldProduct => {
  const size = chunkSize === 65 ? 195 : 128;
  const aligned = (value: number, width: number) => value + ((size + width) % 2) / 2;
  const houses = sites.map(([facing, degrees, x, z]) => {
    const [w, , d] = ref.size;
    const across = aligned(x, degrees % 180 ? d : w);
    const depth = aligned(z, degrees % 180 ? w : d);
    return `house as house_${facing} { at = (${across}, ${depth}); facing = ${facing}; }`;
  });
  const source = parseWorldSource(
    `ashfox 1
world frame_probe {
  import "./${ref.id}.ashfox" as house;
  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;
  terrain { size = ${size}u; chunk_size = ${chunkSize}u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 80; elevation = 46; climate = temperate; }
  settlement village {
    at = (0, 0); radius = 45; center = none; infill = false; dressing = low;
    buildings {
      ${houses.join('\n')}
    }
  }
}`,
    'frame_probe.ashfox',
  );
  return compileWithStdLook(source, {
    structures: new Map([['house', ref]]),
    naturalProps: testWorldNaturalProps(source),
    file: 'frame_probe.ashfox',
  });
};

type Point = WorldCompiledPlacement['position'];

const mount = (p: WorldCompiledPlacement, [x, y, z]: Point): Point => {
  const [px, py, pz] = p.position;
  const [dx, dz] = (
    [
      [x, z],
      [z, -x],
      [-x, -z],
      [-z, x],
    ] as const
  )[p.facingDeg / 90]!;
  return [px + dx, py + y, pz + dz];
};

const regionAt = (world: WorldProduct, [x, y, z]: Point) => {
  const { chunkSize: n, size } = world.heightfield;
  const origin = -size / 2;
  const cx = Math.floor((x - origin) / n);
  const cz = Math.floor((z - origin) / n);
  const ox = origin + cx * n;
  const oz = origin + cz * n;
  const scratch = ensureChunkColumnScratch(null, n * n);
  fillChunkColumnScratch(world, ox, oz, 1, n, scratch);
  return {
    volume: buildChunkVoxelVolume(world, scratch, ox, oz, n, 1, 1, {
      minY: y - 2,
      maxY: y + 7,
    }),
    cx,
    cz,
  };
};

for (const [w, d, chunkSize] of [
  [19, 17],
  [18, 16],
  [18, 17, 65],
] as const) {
  const structure = house('frame_house', w, d);
  const world = worldWith({
    id: structure.id,
    size: structure.grid.size,
    grid: structure.grid,
  });
  if (w === 19) checkHouseTextures(structure, world);
  const door = structure.playableMeta.interactables.find((i) => i.kind === 'door');
  assert.ok(door);
  for (const [name, facing] of sites) {
    const placement = world.settlements[0]!.placements.find((p) => p.alias === `house_${name}`);
    assert.ok(placement);
    assert.equal(placement.facingDeg, facing);
    const { volume, cx, cz } = regionAt(world, placement.position);
    stampWorldArchBlocks(volume, world);
    const actual = volume.subVoxels.filter((v) => v.kind === 'door').sort((a, b) => a.y - b.y)[0];
    assert.ok(actual);
    const point = mount(placement, door.position);
    assert.deepEqual(
      [volume.originX + actual.x + 0.5, volume.minY + actual.y, volume.originZ + actual.z + 0.5],
      point,
      `door mount alignment for ${w}×${d} at ${facing}°`,
    );

    const { meta } = buildWorldChunkArtifact(world, cx, cz);
    const boxes = meta.boxColliders?.filter((b) => b.kind === 'structure') ?? [];
    const blocked = (p: Point) =>
      boxes.some((b) => p.every((v, axis) => v > b.min[axis]! && v < b.max[axis]!));
    for (const dz of [-2, -1, 0, 1]) {
      assert.equal(
        blocked(
          mount(placement, [door.position[0], door.position[1] + 0.75, door.position[2] + dz]),
        ),
        false,
        'walk through the opening at body height',
      );
    }
    assert.equal(
      blocked(mount(placement, [door.position[0] + 1, door.position[1] + 0.75, door.position[2]])),
      true,
      'the adjacent wall still has a collider',
    );
  }
}

const base = worldWith({ id: 'no_grid', size: [8, 4, 8] });
const block: WorldZ3VoxelBlock = {
  x: -1,
  y: 52,
  z: -20,
  shape: 'full',
  tile: 'oak_planks',
  facing: 0,
  kind: 'plaza',
};
const seamWorld = {
  ...base,
  civilBlocks: [
    block,
    { ...block, x: 0, tile: 'spruce_planks' },
    { ...block, tile: 'stone_brick' },
  ] satisfies readonly WorldZ3VoxelBlock[],
};
for (const x of [-0.5, 0.5]) {
  const { volume } = regionAt(seamWorld, [x, block.y, block.z]);
  stampWorldArchBlocks(volume, seamWorld);
  assert.equal(getLayerWorld(volume, -1, block.y, block.z), testLayer('stone_brick'));
  assert.equal(getLayerWorld(volume, 0, block.y, block.z), testLayer('spruce_planks'));
}

const crowded: WorldProduct = {
  ...base,
  pois: Array.from({ length: 257 }, (_, i) => ({
    name: `rock_${i}`,
    asset: 'granite_boulder',
    position: [
      -62 + (i % 16) * 4,
      54 + Math.floor(i / 256) * 3,
      -62 + (Math.floor(i / 16) % 16) * 4,
    ],
    facingDeg: 0,
    scale: 1,
  })),
};
const chunk = buildWorldChunkArtifact(crowded, 0, 0);
const boulderBoxes = chunk.meta.boxColliders?.filter((b) => b.kind === 'boulder') ?? [];
for (const poi of crowded.pois) {
  const [px, , pz] = poi.position;
  assert.ok(
    boulderBoxes.some((b) => b.min[0] <= px && px <= b.max[0] && b.min[2] <= pz && pz <= b.max[2]),
    `${poi.name} keeps its stamped boulder collider past 256 POIs`,
  );
}
assert.equal(chunk.meta.boxColliderCount, chunk.meta.boxColliders?.length);

const testChunkByteBudget = (chunkSize: number, cap: number): void => {
  const size = chunkSize * 2;
  const product = compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world byte_budget {
  terrain { size = ${size}u; chunk_size = ${chunkSize}u; seed = 21; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = ${size / 2}; elevation = 4; climate = temperate; }
}`,
      'byte_budget.ashfox',
    ),
  );
  const bundle = buildWorldGltfBundle(product);
  assert.equal(bundle.chunkSize, chunkSize);
  assert.equal(bundle.chunks.length, 4);
  assert.equal(checkWorldChunkByteBudget(bundle).gate.passed, true);
  // Nominal, X overhang, 90° rotated (Z overhang), and overhang on both axes.
  const overhangs = [
    [0, 0],
    [16, 0],
    [0, 16],
    [16, 16],
  ] as const;
  const exactBytes = new Uint8Array(cap);
  const chunks = bundle.chunks.map((c, i): WorldChunkArtifact => {
    const [dx, dz] = overhangs[i]!;
    const x = c.cx * chunkSize - size / 2;
    const z = c.cz * chunkSize - size / 2;
    return {
      ...c,
      glbBytes: exactBytes,
      meta: {
        ...c.meta,
        boundsMin: [x - dx / 2, c.meta.boundsMin[1], z - dz / 2],
        boundsMax: [x + chunkSize + dx / 2, c.meta.boundsMax[1], z + chunkSize + dz / 2],
      },
    };
  });
  const exact = checkWorldChunkByteBudget({ ...bundle, chunks });
  assert.equal(exact.gate.passed, true, `${chunkSize}m chunks at the cap`);
  assert.equal(exact.maxChunkGlbBytes, cap);
  const oversizedBytes = new Uint8Array(cap + 1);
  const oversized = chunks.map((c) => ({ ...c, glbBytes: oversizedBytes }));
  const failed = checkWorldChunkByteBudget({ ...bundle, chunks: oversized });
  assert.equal(failed.maxChunkGlbBytes, cap + 1);
  assert.equal(failed.gate.passed, false);
  assert.deepEqual(
    failed.gate.targets,
    chunks.map((c) => `${c.glbPath}:bytes`),
  );
  assert.equal(exact.gate.message, `All chunks within <= ${cap} bytes (peak ${cap}) of GLB data.`);
};

testChunkByteBudget(64, MAX_CHUNK_GLB_BYTES);
testChunkByteBudget(128, MAX_CHUNK_GLB_BYTES * 4);
testChunkByteBudget(32, MAX_CHUNK_GLB_BYTES);

const cells: WorldBoxCollider[] = [];
for (let z = 0; z < 4; z += 1) {
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      if (x > 0 && x < 3 && y > 0 && y < 3) continue;
      cells.push({ kind: 'structure', min: [x, y, z], max: [x + 1, y + 1, z + 1] });
    }
  }
}
const tunnel = packWorldBoxes(cells);
assert.equal(tunnel.length, 4, 'packs the walls, floor and roof along all three axes');
for (let z = 0; z < 4; z += 1) {
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const center = [x + 0.5, y + 0.5, z + 0.5] as const;
      const covered = tunnel.some((box) =>
        center.every((v, axis) => box.min[axis]! < v && v < box.max[axis]!),
      );
      assert.equal(covered, x === 0 || x === 3 || y === 0 || y === 3);
    }
  }
}

const sparse: WorldBoxCollider[] = Array.from({ length: 60 }, (_, i) => ({
  kind: 'structure',
  min: [i * 3, i * 3, i * 3],
  max: [i * 3 + 1, i * 3 + 1, i * 3 + 1],
}));
const sparsePacked = packWorldBoxes([
  ...sparse,
  { kind: 'structure', min: [1, 0, 0], max: [2, 1, 1] },
]);
assert.equal(sparsePacked.length, sparse.length, 'sparse packing still merges coplanar runs');
assert.deepEqual(sparsePacked[0]?.max, [2, 1, 1]);

import { PlacementResolver } from '../../src/compiler/world/placement';
import { worldLod0ColumnGrid, blockCentre } from '../../src/compiler/world/columnGrid';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { compileShowcaseWorld } from '../support/showworld';

const flatColumns = (size = 16, chunkSize = 8, gridSize = 33) => ({
  size,
  chunkSize,
  gridSize,
  cellSize: size / (gridSize - 1),
  seaLevel: 0,
  heights: new Float32Array(gridSize ** 2).fill(5),
  waterLevel: new Float32Array(gridSize ** 2).fill(-10),
});

{
  const terrain = flatColumns();
  const resolver = new PlacementResolver(terrain);
  const ring = resolver.ringOffsets(5);
  assert.equal(ring.length, 12);
  assert.ok(ring.every(([x, z]) => Math.hypot(x, z) === 5));
  assert.deepEqual(resolver.ringOffsets(0.5), []);
  const geometry = { footprint: [2, 1], height: 2, pivot: [0, 0, 0] } as const;
  const pose = resolver.ground([0, -0.4], 0, geometry);
  assert.deepEqual(pose.position, [0, 5, -0.5]);
  for (const [dx, dy, reason] of [
    [0.5, 0, /off-grid/],
    [0, -0.1, /buried/],
    [0, 0.1, /floating/],
  ] as const) {
    const failure = resolver.reserveGround(
      'custom',
      { position: [dx, 5 + dy, -0.5], facingDeg: 0 },
      geometry,
    );
    assert.match(failure!, reason);
    assert.match(failure!, /custom cell/);
  }
  terrain.heights[15 * 33 + 17] = 4;
  assert.match(resolver.reserveGround('slope', pose, geometry)!, /floating/);
  terrain.heights.fill(5);
  assert.equal(resolver.reserveGround('first', pose, geometry), null);
  assert.match(resolver.reserveGround('conflict', pose, geometry)!, /occupied by first/);
  assert.match(
    resolver.reserveGround('edge', { position: [8, 5, 0.5], facingDeg: 0 }, geometry)!,
    /missing support/,
  );
  assert.match(resolver.reserveMount('absent', pose, [2, 3], 0, false)!, /off supporting face/);
  assert.match(resolver.reserveMount('span', pose, [2, 3], 0, true)!, /unanchored span/);
  const pivot = { ...geometry, pivot: [0.25, -1, 0.5] as const };
  const rotated = resolver.ground([-3.2, 0], 90, pivot);
  assert.deepEqual(rotated.position, [-4, 6, 0.25]);
  assert.equal(resolver.reserveGround('rotated', rotated, pivot), null);
}
{
  const terrain = flatColumns(1300, 130, 401);
  const { step, n } = worldLod0ColumnGrid(terrain);
  assert.equal(n, 43);
  assert.equal(step, 130 / 43);
  const resolver = new PlacementResolver(terrain);
  const g = { footprint: [2 * step, 3 * step], pivot: [0, 0, 0], height: 1 } as const;
  const box = resolver.ground([-130, 0], 0, g);
  assert.ok(Math.abs(box.position[0] + 130) < 1e-8);
  assert.deepEqual(box, resolver.ground([-130, 0], 0, g));
  assert.equal(resolver.reserveGround('seam', box, g), null);
  const [x, z] = blockCentre(terrain, [-130, 0]);
  assert.match(
    resolver.reserveGround(
      'adjacent',
      { position: [x, 5, z], facingDeg: 0 },
      { ...g, footprint: [1, 1] },
    )!,
    /occupied/,
  );
}
{
  const world = compileShowcaseWorld('lantern_harbor');
  const [first, ...rest] = world.pois;
  const [x, y, z] = first!.position;
  for (const position of [
    [x + 0.5, y, z],
    [x, y + 1, z],
    [x, y - 1, z],
  ] as const) {
    const audit = evaluateWorldAudit({ ...world, pois: [{ ...first!, position }, ...rest] });
    assert.equal(audit.hardGates.find((g) => g.id === 'block_placement')?.passed, false);
  }
}
assert.throws(
  () =>
    compileWithStdLook(
      parseWorldSource(
        `ashfox 1
 world pinned {terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
 poi pinned_y { asset = modern_bollard; at = (2.5, 42, 2.5); } }`,
        'pinned.ashfox',
      ),
    ),
  /pinned_y cell.*floating/,
);

import { worldFixtures } from '../../src/compiler/world/compileCatalogs';
import { groundGeometry } from '../../src/compiler/world/placementFacts';
{
  const file = 'custom.ashfox';
  const source = parseWorldSource(
    `ashfox 1
 world custom {
 import "./reed.ashfox" as reed;
 terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
 poi stand { asset = reed; at = (0, 0); facing = east; scale = 2; }
 }`,
    file,
  );
  const catalog = worldFixtures(
    source,
    new Map([['reed', { id: 'reed', size: [2, 4, 3], role: 'prop' }]]),
    file,
  );
  const facts = groundGeometry(catalog, 'reed', source.pois[0]!.scale);
  assert.deepEqual(facts.footprint, [4, 6]);
  const resolver = new PlacementResolver(flatColumns());
  const pose = resolver.ground([0, 0], 90, facts);
  assert.equal(resolver.reserveGround('stand', pose, facts), null);
  assert.match(
    resolver.reserveGround('crossing', { ...pose, position: [4, 5, 0] }, facts)!,
    /occupied by stand/,
  );
}

import { publishReadonly } from '../../src/readonlyBuffer';
import { measureFixture, scaleGeometry } from '../../src/compiler/world/placementShape';
{
  const template = house('arch_probe', 9, 9).grid;
  const voxels = new Int32Array(5 * 4 * 3);
  for (const x of [0, 2]) {
    for (let y = 1; y <= 3; y++) voxels[y * 15 + x] = 1;
  }
  voxels[46] = 1;
  const geometry = measureFixture({
    ...template,
    size: [5, 4, 3],
    originY: 0,
    voxels: publishReadonly(voxels),
  });
  assert.deepEqual(geometry.pivot, [-1, 1, -1]);
  assert.deepEqual(geometry.footprint, [3, 1]);
  const r = new PlacementResolver(flatColumns());
  const arch = r.ground([0, 0], 90, geometry);
  assert.deepEqual(arch.position, [1.5, 4, -0.5]);
  assert.equal(r.reserveGround('arch', arch, geometry), null);
  const tiny = { footprint: [1, 1], pivot: [0, 0, 0], height: 2 } as const;
  const gap = r.ground([0, 0], 0, tiny);
  assert.match(r.reserveGround('tall', gap, { ...tiny, height: 2.1 })!, /occupied by arch/);
  assert.equal(r.reserveGround('short', gap, tiny), null);
  const scaled = scaleGeometry(geometry, 2);
  assert.deepEqual(scaled.pivot, [-2, 2, -2]);
  const rotated = r.ground([-4, -4], 270, scaled);
  assert.equal(r.reserveGround('scaled', rotated, scaled), null);
}

{
  const resolver = new PlacementResolver(flatColumns());
  const frame: WorldCompiledPlacement = {
    settlement: 'block',
    alias: 'first',
    structure: 'slab',
    position: [0, 5, 0],
    footprint: [2, 2],
    facingDeg: 90,
    padElevation: 5,
    maxClearanceDelta: 0,
  };
  const ref: WorldStructureRef = { id: 'slab', size: [2, 2, 2] };
  assert.equal(resolver.reserveStructure(frame, ref, 5), null);
  assert.match(
    resolver.reserveStructure({ ...frame, alias: 'next', position: [1, 6, 0] }, ref)!,
    /next cell .*intrudes into first/,
  );
  assert.equal(resolver.reserveStructure({ ...frame, position: [2, 5, 0] }, ref), null);
  assert.equal(resolver.reserveStructure({ ...frame, position: [0, 7, 0] }, ref), null);
}
