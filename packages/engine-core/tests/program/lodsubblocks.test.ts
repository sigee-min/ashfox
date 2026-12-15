import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import type { CubeFaceDirection } from '../../src/model/scene';
import type { IntVec3 } from '../../src/project/structure/contract';
import { CARDINALS, DIRS6 } from '../../src/compiler/structure/gridQuery';
import { FACE_BASIS } from '../../src/compiler/structure/mesh/lighting';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/lod';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import type { StructureBakedMesh, StructureGrid } from '../../src/compiler/structure/contract';
import { publishReadonly } from '../../src/readonlyBuffer';

const BOTTOM = 'minecraft:spruce_slab[type=bottom]';
const TOP = 'minecraft:spruce_slab[type=top]';
const WALL = 'minecraft:cobblestone_wall[north=none,south=none,east=none,west=none,up=true]';
const STONE = 'minecraft:stone';
const GLASS = 'minecraft:glass';

interface FaceCase {
  readonly state: string;
  readonly neighbor: 'stone' | 'custom' | 'glass' | 'air';
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly visible: readonly CubeFaceDirection[];
}

const CASES: readonly FaceCase[] = [
  { state: BOTTOM, neighbor: 'stone', from: [0, 0, 0], to: [16, 8, 16], visible: ['up'] },
  { state: TOP, neighbor: 'stone', from: [0, 8, 0], to: [16, 16, 16], visible: ['down'] },
  { state: BOTTOM, neighbor: 'custom', from: [0, 0, 0], to: [16, 8, 16], visible: DIRS6 },
  { state: TOP, neighbor: 'custom', from: [0, 8, 0], to: [16, 16, 16], visible: DIRS6 },
  { state: WALL, neighbor: 'stone', from: [4, 0, 4], to: [12, 16, 12], visible: CARDINALS },
  { state: BOTTOM, neighbor: 'glass', from: [0, 0, 0], to: [16, 8, 16], visible: DIRS6 },
  { state: BOTTOM, neighbor: 'air', from: [0, 0, 0], to: [16, 8, 16], visible: DIRS6 },
];

// Space the enclosed-by-neighbors cases apart; put the air case at the grid corner.
const size: IntVec3 = [4 * CASES.length, 4, 5];
const centerOf = (i: number): IntVec3 => (i === CASES.length - 1 ? [0, 0, 0] : [4 * i + 2, 1, 2]);

const fixtureGrid = (): StructureGrid => {
  const [w, h, d] = size;
  const states = ['minecraft:air', BOTTOM, TOP, WALL, STONE, GLASS];
  const voxels = new Int32Array(w * h * d);
  const customTags = new Array<string | null>(voxels.length).fill(null);
  const customPlacements: StructureGrid['customPlacements'][number][] = [];
  CASES.forEach(({ state, neighbor }, i) => {
    const [x, y, z] = centerOf(i);
    voxels[(y * d + z) * w + x] = states.indexOf(state);
    if (neighbor === 'air') return;
    for (const dir of DIRS6) {
      const [dx, dy, dz] = FACE_BASIS[dir].normal;
      const [nx, ny, nz] = [x + dx, y + dy, z + dz];
      const idx = (ny * d + nz) * w + nx;
      voxels[idx] = states.indexOf(neighbor === 'glass' ? GLASS : STONE);
      if (neighbor !== 'custom') continue;
      customTags[idx] = 'prop#a';
      customPlacements.push({
        x: nx,
        y: ny,
        z: nz,
        assetAlias: 'prop#a',
        fallbackState: STONE,
        facing: 'north',
      });
    }
  });
  return {
    id: 'lod_subblocks',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 7,
    size,
    states: states.map(cell),
    voxels: publishReadonly(voxels),
    customTags,
    customPlacements,
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: voxels.filter((v) => v > 0).length,
    },
  };
};

/** Match the exact quad normal and extent, not a neighboring full-block face on the same plane. */
const hasFace = (
  mesh: StructureBakedMesh,
  c: FaceCase,
  i: number,
  dir: CubeFaceDirection,
): boolean => {
  const [x, y, z] = centerOf(i);
  const origin = [x - size[0] / 2, y, z - size[2] / 2];
  const normal = FACE_BASIS[dir].normal;
  const low = c.from.map((v, a) => origin[a]! + (normal[a] === 1 ? c.to[a]! : v) / 16);
  const high = c.to.map((v, a) => origin[a]! + (normal[a] === -1 ? c.from[a]! : v) / 16);
  return mesh.batches.some(({ positions, normals }) => {
    for (let j = 0; j < positions.length; j += 12) {
      if (!normal.every((v, a) => normals[j + a] === v)) continue;
      if (
        low.every((v, a) => {
          const coords = [0, 3, 6, 9].map((k) => positions[j + k + a]!);
          return Math.min(...coords) === v && Math.max(...coords) === high[a];
        })
      )
        return true;
    }
    return false;
  });
};

const grid = fixtureGrid();
const lighting = { size, sky: new Uint8Array(grid.voxels.length).fill(255) };
const lod0 = buildStructureBakedMesh(testSurfaceCatalog, grid, lighting, {});
const { lod1, lod2 } = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, {});
for (const [tier, mesh] of Object.entries({ lod0, lod1, lod2 })) {
  CASES.forEach((c, i) => {
    // Horizon intentionally omits wall posts; slabs must remain correct in every tier.
    const visible = tier === 'lod2' && c.state === WALL ? [] : c.visible;
    for (const dir of DIRS6) {
      assert.equal(
        hasFace(mesh, c, i, dir),
        visible.includes(dir),
        `${tier} ${c.state} ${c.neighbor} ${dir}`,
      );
    }
  });
}
