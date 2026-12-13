import assert from 'node:assert/strict';
import { PLAYABLE_WORLD } from '../support/sealworlds';
import { hamletFiles, HAMLET_WORLD_PATH } from '../support/hamlet';
import { showcaseEntryNames } from '../support/showcasecache';
import { compileShowcaseWorld } from '../support/showworld';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import {
  assertWorldResidentModels,
  resolveWorldModelImports,
} from '../../src/compiler/directory/worldResidents';
import { bridgeDeckHeightAt } from '../../src/compiler/world/bridgeDeck';
import type { WorldCompiledBridge, WorldProduct } from '../../src/compiler/world/contract';
import { navSurfaceY, worldGridIndex } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const assertResidentImports = (): void => {
  const files = new Map(hamletFiles().map((f) => [f.path, f.source]));
  const unit = parseWorldSource(files.get(HAMLET_WORLD_PATH)!, HAMLET_WORLD_PATH);
  const models = resolveWorldModelImports(unit, HAMLET_WORLD_PATH, (p) => files.get(p));
  assert.ok(models.byArchetype.size > 0, 'resident model imports recognized');
  const world = compileTestWorld(unit, { cottage: [7, 5, 7] }, { cottage: 'dwelling' });
  assert.ok(world.worldState.life?.archetypes.length, 'residents consume model imports');
  assertWorldResidentModels(unit, world, HAMLET_WORLD_PATH, models);
};

const assertZeroDammedRiverCells = (prod: WorldProduct, label: string): void => {
  const hf = prod.heightfield;
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (hf.riverMask[i]! <= 0.25) continue;
    assert.ok(
      hf.waterLevel[i]! > hf.heights[i]! + 0.05,
      `${label}: river cell ${i} dammed (h=${hf.heights[i]} wl=${hf.waterLevel[i]})`,
    );
  }
};

const assertBuildingRiverBuffer = (
  prod: WorldProduct,
  label: string,
  bx: number,
  bz: number,
  footprint: readonly [number, number],
): void => {
  const hf = prod.heightfield;
  const [hw, hd] = [footprint[0] * 0.5, footprint[1] * 0.5];
  const rad = Math.ceil(Math.hypot(hw, hd) + 5);
  for (let dz = -rad; dz <= rad; dz += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      const [wx, wz] = [Math.round(bx) + dx, Math.round(bz) + dz];
      const idx = worldGridIndex(hf, wx, wz);
      if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
      const dist = Math.max(0, Math.abs(wx - bx) - hw, Math.abs(wz - bz) - hd);
      assert.ok(dist >= 4.0, `${label}: ${dist}m < 4.0m river buffer`);
    }
  }
};

const assertBridgeIntegrity = (prod: WorldProduct, label: string, b: WorldCompiledBridge): void => {
  const road = prod.roads.find((r) => r.name === b.roadName);
  assert.ok(road, `${label}: bridge ${b.name} missing road ${b.roadName}`);
  let [bestIdx, bestDist] = [0, Infinity];
  for (let i = 0; i < road.points.length; i += 1) {
    const d = Math.hypot(road.points[i]![0] - b.position[0], road.points[i]![2] - b.position[2]);
    if (d < bestDist) [bestDist, bestIdx] = [d, i];
  }
  const prev = road.points[Math.max(0, bestIdx - 1)]!;
  const next = road.points[Math.min(road.points.length - 1, bestIdx + 1)]!;
  const rLen = Math.max(1e-4, Math.hypot(next[0] - prev[0], next[2] - prev[2]));
  const cross = Math.abs(
    (b.direction[0] * (next[2] - prev[2]) - b.direction[1] * (next[0] - prev[0])) / rLen,
  );
  assert.ok(cross <= 0.25, `${label}: bridge ${b.name} off-tangent (${cross})`);
  for (const sign of [-1, 1] as const) {
    const ex = b.position[0] + sign * b.direction[0] * (b.span * 0.5);
    const ez = b.position[2] + sign * b.direction[1] * (b.span * 0.5);
    const ox = b.position[0] + sign * b.direction[0] * (b.span * 0.5 + 1.0);
    const oz = b.position[2] + sign * b.direction[1] * (b.span * 0.5 + 1.0);
    const step = Math.abs(bridgeDeckHeightAt(b, ex, ez) - navSurfaceY(prod, ox, oz));
    assert.equal(step, 0, `${label}: bridge ${b.name} end discontinuity ${step}m`);
  }
  if (b.style === 'ford') return;
  const hf = prod.heightfield;
  for (let t = 0; t <= 1; t += 0.05) {
    const along = (t - 0.5) * b.span;
    const [wx, wz] = [
      b.position[0] + b.direction[0] * along,
      b.position[2] + b.direction[1] * along,
    ];
    const idx = worldGridIndex(hf, wx, wz);
    if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
    assert.ok(
      bridgeDeckHeightAt(b, wx, wz) >= hf.waterLevel[idx]! + 1.5 - 0.05,
      `${label}: bridge ${b.name} clearance < waterLevel + 1.5m`,
    );
  }
};

const verifyWorld = (prod: WorldProduct): void => {
  const name = prod.id;
  const audit = evaluateWorldAudit(prod);
  const failed = audit.hardGates.filter((g) => !g.passed).map((g) => `${g.id}: ${g.message}`);
  assert.equal(audit.passed, true, `${name} failed audit gates: ${failed.join(', ')}`);
  assertZeroDammedRiverCells(prod, name);
  for (const s of prod.settlements) {
    assert.equal(
      'synthBuildings' in (s.village ?? {}),
      false,
      `${name}:${s.name} must never emit synthBuildings`,
    );
    for (const p of s.placements) {
      assertBuildingRiverBuffer(
        prod,
        `${name}:${s.name}.${p.alias}`,
        p.position[0],
        p.position[2],
        p.footprint,
      );
    }
  }

  assert.ok(
    prod.crossings.every((c) => c.bridged),
    `${name}: all river crossings must be bridged`,
  );
  for (const b of prod.bridges) assertBridgeIntegrity(prod, name, b);
};

assertResidentImports();
// Keep the authored arch and exercise two auto-bridged crossings on a second watershed.
const river = (source: string) => compileTestWorld(parseWorldSource(source, 'river.ashfox'));
const authored = river(PLAYABLE_WORLD);
assert.ok(authored.bridges.some((b) => b.name === 'river_arch'));
verifyWorld(authored);
const paired = river(
  PLAYABLE_WORLD.replace('seed = 55', 'seed = 57').replace(/  bridge river_arch[^}]*}/, ''),
);
assert.ok(paired.crossings.length >= 2, 'multiple river crossings');
assert.ok(
  paired.settlements.some((s) => s.placements.length),
  'buildings near river system',
);
verifyWorld(paired);
for (const id of showcaseEntryNames('worlds')) verifyWorld(compileShowcaseWorld(id));
console.log('world showcase tests ok');
