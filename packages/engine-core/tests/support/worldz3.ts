import assert from 'node:assert/strict';
import { placementBounds } from '../../src/compiler/world/footprint';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { findBridgeDeckAt } from '../../src/compiler/world/bridgeDeck';
import type {
  WorldCompiledBridge,
  WorldProduct,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from '../../src/compiler/world/contract';
import { navSurfaceY, worldGridIndex } from '../../src/compiler/world/walkability';
import { resolveColumnSurface } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { sliceShowcaseWorkspaceCached } from './showcasecache';

const CARDINAL_DEGS = new Set([0, 90, 180, 270]);
const VALID_SHAPES = new Set(['full', 'stair', 'slab', 'wall', 'fence', 'lantern']);

const isInt = (n: number): boolean => Number.isInteger(n);

const assertZ3BlockValid = (blk: WorldZ3VoxelBlock, label: string): void => {
  assert.ok(
    isInt(blk.x) && isInt(blk.y) && isInt(blk.z),
    `${label}: voxel block [${blk.x},${blk.y},${blk.z}] must be integer Z3`,
  );
  assert.ok(CARDINAL_DEGS.has(blk.facing), `${label}: voxel facing ${blk.facing} not cardinal`);
  assert.ok(VALID_SHAPES.has(blk.shape), `${label}: invalid voxel shape ${blk.shape}`);
};

const assertPlacementsAndDoors = (prod: WorldProduct, label: string): void => {
  for (const s of prod.settlements) {
    for (const p of s.placements) {
      const { minX, minZ } = placementBounds(p);
      const half = prod.heightfield.size / 2;
      assert.ok(
        isInt(minX + half) && isInt(p.position[1]) && isInt(minZ + half),
        `${label}:${s.name}.${p.alias} has unaligned footprint edges`,
      );
      assert.ok(
        CARDINAL_DEGS.has(p.facingDeg),
        `${label}:${s.name}.${p.alias} facing ${p.facingDeg} must be cardinal`,
      );
      assert.ok(p.doorThreshold, `${label}:${s.name}.${p.alias} missing doorThreshold`);
      const [dx, dz] = p.doorThreshold;
      assert.ok(isInt(dx) && isInt(dz), `${label}:${s.name}.${p.alias} door [${dx},${dz}] not int`);
      const groundY = navSurfaceY(prod, dx, dz);
      assert.ok(
        Math.abs(groundY - p.padElevation) <= 0.001,
        `${label}:${s.name}.${p.alias} door threshold Δy=${Math.abs(groundY - p.padElevation)}m != 0`,
      );
    }
  }
};

const assertSingleBridgeZ3 = (prod: WorldProduct, b: WorldCompiledBridge, label: string): void => {
  assert.ok(CARDINAL_DEGS.has(b.cardinalDeg ?? -1), `${label}:${b.name} non-cardinal bridge`);
  assert.ok(
    (Math.abs(b.direction[0]) === 1 && b.direction[1] === 0) ||
      (b.direction[0] === 0 && Math.abs(b.direction[1]) === 1),
    `${label}:${b.name} direction [${b.direction.join(',')}] must be cardinal unit`,
  );
  assert.ok(
    b.deckY !== undefined &&
      isInt(b.deckY) &&
      b.deckEnds[0] === b.deckY &&
      b.deckEnds[1] === b.deckY,
    `${label}:${b.name} must have flat integer deckY`,
  );
  assert.ok(
    b.widthBlocks !== undefined && isInt(b.widthBlocks) && b.widthBlocks >= 1,
    `${label}:${b.name} invalid widthBlocks`,
  );
  assert.ok(b.spanEndpoints, `${label}:${b.name} missing spanEndpoints`);
  for (const [ex, ez] of b.spanEndpoints) {
    assert.ok(isInt(ex) && isInt(ez), `${label}:${b.name} span endpoint [${ex},${ez}] not int`);
  }
  assert.ok(b.pierCoords && b.pierCoords.length >= 2, `${label}:${b.name} missing pierCoords`);
  for (const [px, pz] of b.pierCoords) {
    assert.ok(isInt(px) && isInt(pz), `${label}:${b.name} pier [${px},${pz}] not int`);
  }
  assert.ok(b.kit && b.kit.length > 0, `${label}:${b.name} missing bridge kit stamps`);
  for (const stamp of b.kit) {
    assert.ok(
      stamp.structure.startsWith(`bridge_${b.style}.`),
      `${label}:${b.name} stamp ${stamp.structure} is not a bridge_${b.style} slice`,
    );
  }
  assertBridgeWaterClearance(prod, b, label);
};

const assertBridgeWaterClearance = (
  prod: WorldProduct,
  b: WorldCompiledBridge,
  label: string,
): void => {
  const hf = prod.heightfield;
  for (const sign of [-1, 1] as const) {
    const ox = b.position[0] + sign * b.direction[0] * (b.span * 0.5 + 1);
    const oz = b.position[2] + sign * b.direction[1] * (b.span * 0.5 + 1);
    assert.equal(navSurfaceY(prod, ox, oz), b.deckY, `${label}:${b.name} approach step != 0`);
  }
  if (b.style === 'ford') return;
  for (let t = 0; t <= 1; t += 0.05) {
    const along = (t - 0.5) * b.span;
    const idx = worldGridIndex(
      hf,
      b.position[0] + b.direction[0] * along,
      b.position[2] + b.direction[1] * along,
    );
    if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
    assert.ok(
      b.deckEnds[0] >= hf.waterLevel[idx]! + 1.5 - 0.05,
      `${label}:${b.name} clearance < waterLevel + 1.5m`,
    );
  }
};

const assertZeroDammedRivers = (prod: WorldProduct, label: string): void => {
  const hf = prod.heightfield;
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (hf.riverMask[i]! <= 0.25) continue;
    assert.ok(hf.waterLevel[i]! > hf.heights[i]! + 0.05, `${label}: river cell ${i} dammed`);
  }
};

const assertCivilAssemblies = (prod: WorldProduct, label: string): void => {
  assert.ok(prod.civilBlocks && prod.civilBlocks.length > 0, `${label}: missing civilBlocks`);
  for (const blk of prod.civilBlocks) assertZ3BlockValid(blk, `${label}:civil`);
  const z3 = prod.z3Civil;
  assert.ok(z3, `${label}: missing z3Civil summary`);
  const totalCols = prod.settlements.reduce((acc, s) => acc + s.placements.length, 0);
  if (totalCols > 0) {
    assert.ok(z3.foundations.length > 0, `${label}: expected stone foundations under buildings`);
  }
  for (const col of [...z3.foundations, ...z3.terraceWalls, ...z3.roadShoulders]) {
    assert.ok(
      isInt(col.x) && isInt(col.z) && isInt(col.minY) && isInt(col.maxY) && col.minY <= col.maxY,
      `${label}: invalid Z3 column ${col.kind}`,
    );
  }
  for (const st of z3.stairs) {
    assert.ok(isInt(st.x) && isInt(st.y) && isInt(st.z), `${label}: invalid Z3 stair`);
  }
};

const assertEvaluatedStructureCatalog = (prod: WorldProduct, label: string): void => {
  assert.ok(prod.structures, `${label}: WorldProduct missing evaluated structures catalog`);
  const refs = Object.values(prod.structures) as readonly WorldStructureRef[];
  assert.ok(refs.length > 0, `${label}: empty structures catalog`);
  for (const ref of refs) {
    assert.ok(ref.grid, `${label}:${ref.id} missing evaluated StructureGrid`);
    assert.ok(ref.blockDescriptors, `${label}:${ref.id} missing blockDescriptors`);
    const states = Object.values(ref.blockDescriptors);
    const hasShell = states.some((d) => !d.furniture);
    assert.ok(hasShell, `${label}:${ref.id} must have non-furniture structural shell descriptors`);
    for (const d of ref.doorThresholds ?? []) {
      assert.ok(
        isInt(d.localBlock[0]) && isInt(d.localBlock[1]) && isInt(d.localBlock[2]),
        `${label}:${ref.id} structure door localBlock must be integer`,
      );
    }
  }
};

const PAVED_ROAD_SURFACES = new Set([0, 2, 5, 6]);
const FORBIDDEN_PAVED_TILES = new Set(['alpine_rock', 'riverbed_pebble', 'dirt', 'dirt_path']);

const assertPavedCarriagewayDiscipline = (prod: WorldProduct, label: string): void => {
  const hf = prod.heightfield;
  const seed = prod.source.terrain.seed;
  const n = hf.gridSize;
  const half = hf.size * 0.5;
  for (let gz = 0; gz < n; gz += 1) {
    const wz = -half + gz * hf.cellSize;
    for (let gx = 0; gx < n; gx += 1) {
      const idx = gz * n + gx;
      if (hf.roadMask[idx]! < 0.85 || !PAVED_ROAD_SURFACES.has(hf.roadSurface[idx]!)) continue;
      const wx = -half + gx * hf.cellSize;
      const surf = resolveColumnSurface(hf, idx, {
        wx,
        wz,
        y: Math.round(hf.heights[idx]!) - 1,
        seed,
      });
      assert.equal(
        FORBIDDEN_PAVED_TILES.has(surf.tile),
        false,
        `${label}: paved road cell (${gx},${gz}) surface=${hf.roadSurface[idx]} speckled with ${surf.tile}`,
      );
    }
  }
};

const assertRoadSlabsAndStairsSafe = (prod: WorldProduct, label: string): void => {
  const hf = prod.heightfield;
  const blocks = prod.civilBlocks ?? [];
  const roadSlabs = blocks.filter((b) => b.kind === 'road_slope' && b.shape === 'slab');
  const roadStairs = blocks.filter(
    (b) => b.kind === 'staircase' && b.shape === 'stair' && b.half !== undefined,
  );
  assert.ok(roadSlabs.length > 0, `${label}: expected 0.5m road_slope slabs on gentle road slopes`);
  const slopeTopByCol = new Map<string, number>();
  for (const blk of [...roadSlabs, ...roadStairs]) {
    const expectedTop = blk.shape === 'slab' ? blk.y + 0.5 : blk.y + 0.75;
    const colKey = `${blk.x},${blk.z}`;
    slopeTopByCol.set(colKey, Math.max(slopeTopByCol.get(colKey) ?? -Infinity, expectedTop));
    if (blk.kind === 'road_slope') {
      assert.equal(blk.half, 'bottom', `${label}: road_slope slab must use half='bottom'`);
    }
    const [wx, wz] = [blk.x + 0.5, blk.z + 0.5];
    assert.ok(
      navSurfaceY(prod, wx, wz) >= expectedTop - 1e-3,
      `${label}: navSurfaceY(${wx},${wz})=${navSurfaceY(prod, wx, wz)} buried below road ${blk.shape} top ${expectedTop}`,
    );
    assert.equal(
      Boolean(findBridgeDeckAt(prod.bridges, wx, wz)),
      false,
      `${label}: road slope block (${blk.x},${blk.y},${blk.z}) overlaps bridge deck`,
    );
    const idx = worldGridIndex(hf, wx, wz);
    assert.equal(
      hf.riverMask[idx]! > 0.25 && hf.waterLevel[idx]! > hf.heights[idx]! + 0.05,
      false,
      `${label}: road slope block (${blk.x},${blk.y},${blk.z}) sits in active river`,
    );
    for (const s of prod.settlements) {
      for (const p of s.placements) {
        if (!p.doorThreshold) continue;
        assert.ok(
          Math.hypot(wx - p.doorThreshold[0], wz - p.doorThreshold[1]) > 1.2,
          `${label}: road slope block collides with door threshold ${s.name}.${p.alias}`,
        );
      }
    }
  }
  for (const node of prod.navGraph.nodes) {
    if (node.kind === 'cave' || node.kind === 'bridge') continue;
    const slopeTop = slopeTopByCol.get(
      `${Math.floor(node.position[0])},${Math.floor(node.position[2])}`,
    );
    if (slopeTop === undefined) continue;
    assert.ok(
      node.position[1] >= slopeTop - 0.02,
      `${label}: nav node ${node.id} at y=${node.position[1]} buried inside road slope surface ${slopeTop}`,
    );
  }
};

/** Every Z3 civil invariant for one compiled world; `checkCatalog` adds the structure catalog. */
export const assertWorldZ3Civil = (
  prod: WorldProduct,
  label: string,
  checkCatalog: boolean,
): void => {
  const audit = evaluateWorldAudit(prod);
  const failed = audit.hardGates.filter((g) => !g.passed).map((g) => g.id);
  assert.equal(audit.passed, true, `${label} failed audit gates: ${failed.join(', ')}`);
  assertZeroDammedRivers(prod, label);
  assertPlacementsAndDoors(prod, label);
  for (const b of prod.bridges) assertSingleBridgeZ3(prod, b, label);
  assertCivilAssemblies(prod, label);
  assertPavedCarriagewayDiscipline(prod, label);
  assertRoadSlabsAndStairsSafe(prod, label);
  if (checkCatalog) assertEvaluatedStructureCatalog(prod, label);
};

/** One showcase world through real sliced workspace compilation, with its structure grids. */
export const assertShowcaseWorldZ3Civil = (name: string): void => {
  const compiled = sliceShowcaseWorkspaceCached({ worlds: [name] });
  const entry = compiled.products.find((p) => p.kind === 'world' && p.world.id === name);
  assert.ok(entry && entry.kind === 'world', `missing compiled showcase world ${name}`);
  assertWorldZ3Civil(entry.world, name, true);
};
