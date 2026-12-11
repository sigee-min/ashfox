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
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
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
import { loadShowcasePropModelsCached } from '../support/propbundle';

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
  return compileStructureUnits(file, new Map([[file, unit]]), {}, (_owner, spec) => spec);
};

const sites = [
  ['south', 0, -45, -45],
  ['east', 90, 45, -45],
  ['north', 180, -45, 45],
  ['west', 270, 45, 45],
] as const;

const worldWith = (ref: WorldStructureRef, chunkSize = 64): WorldProduct => {
  const size = chunkSize === 65 ? 195 : 128;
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
      ${sites.map(([facing, , x, z]) => `house as house_${facing} { at = (${x}, ${z}); facing = ${facing}; }`).join('\n')}
    }
  }
}`,
    'frame_probe.ashfox',
  );
  return compileWithStdLook(source, {
    structures: new Map([['house', ref]]),
    naturalProps: testWorldNaturalProps(source),
    models: loadShowcasePropModelsCached(),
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
  assert.equal(getLayerWorld(volume, -1, block.y, block.z), resolveAnyTileLayer('stone_brick'));
  assert.equal(getLayerWorld(volume, 0, block.y, block.z), resolveAnyTileLayer('spruce_planks'));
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
