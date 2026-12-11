import assert from 'node:assert/strict';
import { gridCellIndex, type VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { buildRoadCoreLock } from '../../src/compiler/world/village/curbing';
import {
  ASPHALT_SURFACE,
  COBBLE_SURFACE,
  keepRoadway,
} from '../../src/compiler/world/village/paving';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import { cloneEnv, makeEnv, makeFixtureVillage, paintRoadLine } from '../support/worldpaving';

const trackPavementAccess = (
  env: VillageTerrainEnv,
): {
  readonly tracked: VillageTerrainEnv;
  readonly stats: { reads: number; writes: number; maxDistSq: number };
} => {
  const stats = { reads: 0, writes: 0, maxDistSq: 0 };
  const recordIdx = (prop: string | symbol): void => {
    if (typeof prop !== 'string') return;
    const idx = Number(prop);
    if (!Number.isInteger(idx) || idx < 0) return;
    const gx = idx % env.gridSize;
    const gz = (idx - gx) / env.gridSize;
    const half = (env.gridSize - 1) * 0.5;
    stats.maxDistSq = Math.max(stats.maxDistSq, (gx - half) ** 2 + (gz - half) ** 2);
  };
  const wrap = <T extends Float32Array | Uint8Array>(arr: T): T =>
    new Proxy(arr, {
      get(target, prop, receiver) {
        if (prop === 'slice') {
          return () => {
            throw new Error('Unexpected full-grid slice() on world pavement buffer');
          };
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.reads += 1;
          recordIdx(prop);
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stats.writes += 1;
          recordIdx(prop);
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
  return {
    tracked: { ...env, roadMask: wrap(env.roadMask), roadSurface: wrap(env.roadSurface) },
    stats,
  };
};

// Bounded local access & zero full-grid slice() on a large world (257x257 = 66,049 cells).
for (const regime of ['medieval_town', 'modern_urban'] as const) {
  const baseEnv = makeEnv(257, 256);
  // Incoming local highway crossing the settlement at (0, 0) + distant road far away at (110, 110).
  const roadSurf = regime === 'modern_urban' ? ASPHALT_SURFACE : COBBLE_SURFACE;
  paintRoadLine(baseEnv, -24, 2, 24, 2, 2, 0.96, roadSurf);
  paintRoadLine(baseEnv, 96, 96, 120, 120, 2, 0.96, roadSurf);
  const { village, lanes, roads } = makeFixtureVillage(regime, 0, 0);
  const lock = buildRoadCoreLock(roads, baseEnv);

  const { tracked, stats } = trackPavementAccess(cloneEnv(baseEnv));
  const saved = keepRoadway(tracked, village, lanes);
  const captureReads = stats.reads;
  assert.ok(
    captureReads > 0 && captureReads < baseEnv.roadMask.length * 0.05,
    `${regime}: capture reads (${captureReads}) must scale with local footprint, not world area (${baseEnv.roadMask.length})`,
  );
  // Distant road at (110, 110) is > 130m from (0, 0); local capture must stay strictly local.
  assert.ok(
    Math.sqrt(stats.maxDistSq) < 40,
    `${regime}: capture touched cells too far from settlement (dist=${Math.sqrt(stats.maxDistSq).toFixed(1)})`,
  );

  // Overwrite cells locally and restore both without lock and with lock.
  stats.reads = 0;
  stats.writes = 0;
  const centerIdx = gridCellIndex(tracked, 0, 2);
  tracked.roadSurface[centerIdx] = URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  tracked.roadMask[centerIdx] = 0.5;
  saved.restore();
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(tracked.roadMask[centerIdx], 0.5, 'unlocked restore preserves roadMask');
  const unlockedWrites = stats.writes;
  assert.ok(
    unlockedWrites < 400,
    `${regime}: unlocked restore writes (${unlockedWrites}) must scale with local paved cells`,
  );

  stats.writes = 0;
  saved.restore(lock);
  assert.equal(tracked.roadSurface[centerIdx], roadSurf);
  assert.equal(
    tracked.roadMask[centerIdx],
    Math.fround(0.96),
    'locked restore recovers original roadMask',
  );
  assert.ok(
    stats.writes < 400,
    `${regime}: locked restore writes (${stats.writes}) must scale with local locked paved cells`,
  );

  // Distant road cells must remain untouched and intact.
  const distantIdx = gridCellIndex(tracked, 110, 110);
  assert.equal(tracked.roadMask[distantIdx], Math.fround(0.96));
  assert.equal(tracked.roadSurface[distantIdx], roadSurf);
}

// Empty-grid boundary safety: zero gridSize returns a safe no-op restore.
{
  const emptyEnv = makeEnv(0, 0);
  const { village, lanes } = makeFixtureVillage('medieval_town', 0, 0);
  const saved = keepRoadway(emptyEnv, village, lanes);
  saved.restore();
  saved.restore(new Uint8Array(0));
}

console.log('worldpaving: ok');
