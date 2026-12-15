import { facadeTrim } from '../../src/compiler/world/facade';
import { testStructureCatalog } from '../support/look';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { DIR_BIT } from '../../src/compiler/structure/trim/trimEaves';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import {
  TrimProfileRegistry,
  resolveTrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';
import { BatchStore, finalizeBatchDraft } from '../../src/compiler/structure/mesh/batch';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { emitArchitecturalTrims } from '../../src/compiler/structure/trim/trim';
import { OUTWARD } from '../../src/compiler/structure/mesh/subvoxelTrim';
import { emitChunkArchTrims } from '../../src/export/targets/gltf/world/worldArchTrims';
import { trimSurfaceLayer } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { bareGrid, trimProbe, fixture } from '../support/trimprobe';

const customProfile = (headerAccent: boolean, headerDepth: number) => {
  const base = resolveTrimProfile(testStructureCatalog.trim, 'industrial');
  const opening = { ...base.slots.opening, headerAccent, headerDepth };
  return {
    ...base,
    arch: 'observatory',
    accentTile: 'copper_course',
    slots: { ...base.slots, opening },
  };
};

for (const enabled of [false, true]) {
  const profile = new TrimProfileRegistry(testSurfaceCatalog, [customProfile(enabled, 3)]).get(
    'observatory',
  );
  const grid = bareGrid([3, 3, 2], ['minecraft:stone']);
  grid.voxels.fill(1, 12, 15);
  const { t, boxes } = trimProbe({
    ...grid,
    openings: [{ kind: 'door', room: 'entry', wall: 'south', from: [0, 0, 0], to: [2, 1, 0] }],
  });
  emitWindowAndDoorTrims({ ...t, profile });
  const accents = boxes.filter((box) => box.tile === profile.accentTile);
  assert.equal(accents.length, enabled ? 1 : 0);
  if (enabled) {
    assert.equal(accents[0]!.from[2], 16 + 2.4);
    assert.equal(accents[0]!.to[2], 16 + 2.8);
  }
}

// Both gaps are positive until translated to the south/east wall.
const shallow = 1.4 + Number.EPSILON;
assert.throws(
  () => new TrimProfileRegistry(testSurfaceCatalog, [customProfile(true, shallow)]),
  /header accent/,
);
assert.doesNotThrow(
  () => new TrimProfileRegistry(testSurfaceCatalog, [customProfile(false, shallow)]),
);

const base = resolveTrimProfile(testStructureCatalog.trim, 'medieval');
const opening = { ...base.slots.opening, headerDepth: 3.8 };
const canopy = { ...base.slots.canopy, projection: 6.5 + 4 * Number.EPSILON };
const narrow = { ...base, arch: 'arcade', slots: { ...base.slots, opening, canopy } };
assert.throws(() => new TrimProfileRegistry(testSurfaceCatalog, [narrow]), /canopy bracket/);

const world = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world trim_probe {
 terrain { size = 64u; chunk_size = 32u; hydrology { rivers = 0; lakes = false; } }
 region land { landform = continent; at = (0,0); radius = 30; elevation = 20; climate = temperate; blend = 4; }
}`,
    'trim_probe.ashfox',
  ),
);

type Wall = keyof typeof OUTWARD;
const makeHeader = (
  wall: Wall,
  width: number,
  blocked: number,
  arch: 'rustic' | 'modern' | 'gothic' | 'industrial',
) => {
  const grid = bareGrid([7, 3, 7], ['minecraft:stone']);
  const [dx, dz] = OUTWARD[wall];
  const at = (u: number, y: number) => [dz ? u + 1 : 3, y, dx ? u + 1 : 3] as const;
  for (let i = 0; i < width; i++) {
    const [x, , z] = at(i, 2);
    grid.voxels[98 + z * 7 + x] = 1;
    if (i === blocked) grid.voxels[98 + (z + dz) * 7 + x + dx] = 1;
  }
  const room = fixture.interiors![0]!;
  const interiors = [
    { ...room, input: { ...room.input, style_dna: { ...room.input.style_dna, arch } } },
  ];
  return trimProbe({
    ...grid,
    originY: 0,
    interiors,
    openings: [{ kind: 'window', room: room.room_id, wall, from: at(0, 0), to: at(width - 1, 1) }],
  });
};

const checkArea = (
  positions: ArrayLike<number>,
  normals: ArrayLike<number>,
  y: number,
  normal: number,
  material: (vertex: number) => boolean,
) => {
  let area = 0;
  for (let i = 0; i < positions.length; i += 12) {
    if (Math.abs(positions[i + 1]! - y) > 1e-6 || !normals[i + 1]) continue;
    assert.equal(normals[i + 1], normal);
    assert.ok(material(i / 3));
    area += Math.abs((positions[i + 6]! - positions[i]!) * (positions[i + 8]! - positions[i + 2]!));
  }
  return area;
};

for (const wall of ['north', 'south', 'east', 'west'] as const) {
  for (const width of [2, 3, 4, 5]) {
    for (const blocked of [-1, Math.floor((width - 1) / 2), Math.floor(width / 2), 0]) {
      const { t, boxes } = makeHeader(wall, width, blocked, 'gothic');
      emitWindowAndDoorTrims(t);
      const keys = boxes.filter((b) => b.to[1] - b.from[1] === 6.8);
      const clear = Math.abs(blocked - (width - 1) / 2) > 0.5;
      assert.equal(keys.length, Number(clear));
      const axis = OUTWARD[wall][0] ? 2 : 0;
      for (const key of keys)
        assert.equal(key.p[axis] * 16 + (key.from[axis] + key.to[axis]) / 2, 16 + width * 8);
    }
  }
  for (const [arch, split, extension] of [
    ['rustic', 4.2, 0.7],
    ['modern', 1.2, 1],
    ['gothic', 4, 0.5],
    ['industrial', 4, -0.6],
  ] as const) {
    const {
      t: { ctx },
    } = makeHeader(wall, 3, -1, arch);
    const { grid, descriptors } = ctx;
    const { lighting } = computeStructureLighting(grid, descriptors, {});
    const batches = new BatchStore();
    emitArchitecturalTrims(
      { ...ctx, lighting, batches },
      { from: [0, 0, 0], to: [0, 0, 0], uvs: [], colors: [] },
    );
    const opening = resolveTrimProfile(testStructureCatalog.trim, arch).slots.opening;
    const tile = arch === 'rustic' ? opening.keystoneTile : opening.headerTile;
    const expected = (3 * Math.abs(extension)) / 16;
    const y = 2 + split / 16;
    const normal = -Math.sign(extension);
    let area = 0;
    for (const batch of batches.values()) {
      const mesh = finalizeBatchDraft(batch);
      area += checkArea(mesh.positions, mesh.normals, y, normal, () => batch.tileId === tile);
    }
    assert.ok(Math.abs(area - expected) < 1e-6, `${arch} ${wall} structure area ${area}`);
    const terrain = createTerrainMeshBuffers();
    const placement = {
      alias: 'test',
      structure: 'test',
      settlement: 'town',
      position: [0, 0, 0],
      footprint: [7, 7],
      facingDeg: 90,
      padElevation: 0,
      maxClearanceDelta: 0,
    } as const;
    const product = {
      ...world,
      structures: {
        test: {
          id: 'test',
          emissiveAliases: {},
          grid,
          facadeTrim: facadeTrim(grid),
          size: grid.size,
        },
      },
      settlements: [
        {
          name: 'town',
          at: [0, 0] as const,
          radius: 10,
          safeZone: 10,
          padElevation: 0,
          placements: [placement],
        },
      ],
    };
    emitChunkArchTrims(product, terrain, createTerrainMeshBuffers(), {
      minX: -10,
      maxX: 10,
      minZ: -10,
      maxZ: 10,
    });
    const worldArea = checkArea(
      terrain.positions,
      terrain.normals,
      y,
      normal,
      (v) => terrain.uv1![v * 2 + 1] === trimSurfaceLayer(product, tile) / 255,
    );
    assert.ok(Math.abs(worldArea - expected) < 1e-6, `${arch} ${wall} world area ${worldArea}`);
  }
}

{
  const grid = bareGrid([1, 3, 1], ['minecraft:stone']);
  grid.voxels[2] = 1;
  const { t } = trimProbe({
    ...grid,
    openings: [{ kind: 'door', room: 'hall', wall: 'north', from: [0, 0, 0], to: [0, 1, 0] }],
  });
  const profile = new TrimProfileRegistry(testSurfaceCatalog, [customProfile(false, 1.2)]).get(
    'observatory',
  );
  const masks: number[] = [];
  emitWindowAndDoorTrims({
    ...t,
    profile,
    emitBox: (_p, _s, _spec, _tile, mask) => masks.push(mask),
  });
  assert.deepEqual(masks, [DIR_BIT.south | DIR_BIT.up, DIR_BIT.south | DIR_BIT.down]);
}
