import { testBridgeProfiles } from '../support/look';
import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { testKits } from '../support/fixtures';
import { verifyBridgeGrading } from './bridgegrading';
import { gradeBridgeApproaches } from '../../src/compiler/world/bridgeApproach';
import { clampPolylineSlopes } from '../../src/compiler/world/roadSlope';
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
  const models = resolveWorldModelImports(
    unit,
    HAMLET_WORLD_PATH,
    (p) => files.get(p),
    undefined,
    undefined,
    testBridgeProfiles.themes.imports(unit, HAMLET_WORLD_PATH).lifeModels,
  );
  assert.ok(models.byArchetype.size > 0, 'resident model imports recognized');
  const people = unit.entryImports.find((imp) => imp.alias === 'npc_villager')!;
  const resolve = (alias: string) =>
    resolveWorldModelImports(
      { ...unit, entryImports: [{ ...people, alias }] },
      HAMLET_WORLD_PATH,
      (path) => files.get(path)?.replaceAll('npc_villager', 'miner'),
      undefined,
      undefined,
      new Set(['people.miner']),
    );
  assert.equal(resolve('people').byArchetype.get('miner'), models.byArchetype.get('npc_villager'));
  assert.throws(() => resolve('others'), /model providing/);
  const world = compileTestWorld(unit, { cottage: [7, 5, 7] }, { cottage: 'dwelling' });
  assert.ok(world.worldState.life?.residentModels.length, 'residents consume model imports');
  const { stamps } = kitReferences(testKits);
  assertWorldResidentModels(unit, world, HAMLET_WORLD_PATH, models, stamps);
  const unused = parseWorldSource(
    files
      .get(HAMLET_WORLD_PATH)!
      .replace(
        'world hamlet {',
        'world hamlet { import "../structures/trees/silver_birch.ashfox" as silver_birch;',
      ),
    HAMLET_WORLD_PATH,
  );
  assert.throws(
    () => assertWorldResidentModels(unused, world, HAMLET_WORLD_PATH, models, stamps),
    /silver_birch/,
  );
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
  if (b.profile.kit === 'ford') return;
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

verifyBridgeGrading();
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

{
  const points = [
    [-10, 5, 0],
    [0, 5, 0],
    [10, 5, 0],
    [10, 5, -10],
    [0, 5, -10],
    [0, 5, 0],
    [0, 5, 10],
  ] as const;
  const original = structuredClone(points);
  const mask = new Float32Array(21 * 21);
  const [graded] = gradeBridgeApproaches(
    [
      {
        name: 'loop',
        width: 2,
        kind: 'road',
        surface: 'dirt',
        maxSlopeLimit: 0.4,
        actualMaxSlope: 0,
        points,
      },
    ],
    [
      {
        name: 'span',
        roadName: 'loop',
        position: [0, 6, 0],
        direction: [1, 0],
        span: 4,
        width: 2,
        deckEnds: [5, 5],
        profile: testBridgeProfiles.authored('test.ashfox', 'arch'),
      },
    ],
    new Map([['loop', { locked: points.map(() => false), floors: points.map(() => -1e6) }]]),
    {
      heights: new Float32Array(mask.length).fill(5),
      waterLevel: new Float32Array(mask.length),
      seaLevel: 0,
      roadMask: mask,
      roadSurface: new Uint8Array(mask.length),
      gridSize: 21,
      size: 20,
      riverMask: new Float32Array(mask.length),
      lockedPads: new Uint8Array(mask.length),
      floodFloor: undefined,
      tunnelSkip: () => false,
    },
  );
  assert.deepEqual(
    graded!.points.map((p) => p[1]),
    [5, 6, 5, 5, 5, 5, 5],
  );
  assert.deepEqual(points, original);
  assert.ok(mask[10 * 21 + 3]! > 0, 'deck height change stamps the long approach beyond the lip');
}

type Point = [number, number, number];
for (const rise of [0, 0.2]) {
  let visits = 0;
  const points = Array.from({ length: 5 }, (_, i): Point => [i, rise * i, 0]);
  Object.defineProperty(points[2]!, 0, {
    get() {
      visits++;
      return 2;
    },
  });
  clampPolylineSlopes(points, 0.25, []);
  assert.equal(visits, 6, 'one length scan and one forward/backward pair');
}

// Compare with the fixed sixteen-pair solver on adjacent locks, coincident points
// and spans whose endpoint rise exceeds the nominal grade.
const referenceSpan = (points: Point[], start: number, end: number) => {
  const length = points[end]![0] - points[start]![0];
  const rise = Math.abs(points[end]![1] - points[start]![1]);
  const limit = length > 1e-3 ? Math.max(0.25, (rise / length) * 1.001) : 0.25;
  for (let pass = 0; pass < 16; pass++) {
    for (const step of [1, -1]) {
      const [a, b] = step === 1 ? ([start, end] as const) : ([end, start] as const);
      for (let i = a + step; i !== b; i += step) {
        const p = points[i]!,
          prev = points[i - step]!;
        const d = Math.abs(p[0] - prev[0]) * limit;
        p[1] = Math.max(prev[1] - d, Math.min(prev[1] + d, p[1]));
      }
    }
  }
};
{
  let seed = 123;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let trial = 0; trial < 80; trial++) {
    let x = 0;
    const points = Array.from({ length: 15 }, (): Point => [(x += next() % 3), next() % 40, 0]);
    const expected = structuredClone(points);
    const locks = points.map((_, i) => i === 1 || i === 2 || next() % 5 === 0);
    let start = 0;
    for (let end = 1; end < points.length; end++) {
      if (!locks[end] && end !== points.length - 1) continue;
      referenceSpan(expected, start, end);
      start = end;
    }
    clampPolylineSlopes(points, 0.25, locks);
    assert.deepEqual(points, expected);
  }
}

console.log('world showcase tests ok');
