import { testBridgeProfiles, testThemes } from '../support/look';
import assert from 'node:assert/strict';
import { applyPreHydrologySiteEnvelopes } from '../../src/compiler/world/hydroSite';
import { indexSiteExclusions } from '../../src/compiler/world/siteExclusions';
import { parseWorldSource } from '../../src/project/world';
import type { WorldSourceUnit, WorldSettlementSpec } from '../../src/project/world/contract';

const source = parseWorldSource(
  `ashfox 1
world sites {
 import "./keep.ashfox" as keep;
 terrain { size = 64u; chunk_size = 64u; seed = 14; hydrology { rivers = 0; lakes = false; } }
 settlement alpha { at = (0,0); radius = 12; flatten { blend = 8; } buildings { use k1 : keep { offset = (0,0,0); facing = south; } } }
}`,
  'sites.ashfox',
);
const site = { ...source.settlements[0]!, theme: testThemes.rural };
const terrain = { ...source.terrain, seaLevel: 0 };
const bridge = { name: 'crossing', onRoad: 'road', at: [-20, 0], span: 8, style: 'arch' } as const;
const cave = {
  name: 'cave',
  file: 'sites.ashfox',
  span: site.span,
  profile: 'karst_cavern',
  entrance: [18, 0, 20],
  hasExplicitY: true,
  exitHasY: false,
  path: [],
  radius: 2,
  connectRoads: false,
  section: testBridgeProfiles.cave('test.ashfox', 'karst_cavern').value,
  lighting: 'none',
  chambers: [],
  branches: [],
} as const;
const other: WorldSettlementSpec = { ...site, name: 'other', at: [16, 0] };

for (const n of [65, 1025]) {
  const features: WorldSourceUnit = {
    ...source,
    bridges: [bridge],
    caves: [cave],
    settlements: [site, other],
  };
  const blocked = indexSiteExclusions(features, n, 64);
  for (let i = 0; i < n * n; i++) {
    const x = ((i % n) * 64) / (n - 1) - 32;
    const z = (Math.floor(i / n) * 64) / (n - 1) - 32;
    const dist = Math.hypot(x, z);
    const brute =
      Math.hypot(x + 20, z) <= 8 ||
      Math.hypot(x - 18, z - 20) <= 8 ||
      (dist > 10 && Math.hypot(x - 16, z) <= 13);
    assert.equal(blocked(i, dist, 10, 12), brute);
  }
}

for (const count of [50, 100]) {
  let reads = 0;
  const caves = Array.from({ length: count }, () => ({
    ...cave,
    get entrance() {
      reads++;
      return cave.entrance;
    },
  }));
  const n = 1025;
  applyPreHydrologySiteEnvelopes(
    {
      ...source,
      caves,
      settlements: [{ ...site, radius: 48, flatten: { blend: 8, elevation: 10 } }],
    },
    new Float32Array(n * n),
    n,
    64,
    64 / 1024,
  );
  assert.ok(reads <= 2 * count);
}

for (const harbor of [true, false]) {
  for (const elevation of [undefined, 0, 7]) {
    const spec: WorldSettlementSpec = {
      ...site,
      flatten: { blend: 8, elevation },
      village: {
        plan: 'plaza_ring',
        center: 'well',
        districts: harbor ? { shoreline: 'harbor_quay' } : { civic_plaza: 'civic_plaza' },
      },
    };
    const unit = { ...source, terrain, settlements: [spec] };
    const heights = new Float32Array(65 ** 2).fill(12);
    const center = 32 * 65 + 32;
    heights[center] = 0;
    heights[center + 1] = 6;
    heights[center - 1] = 14;
    const locks = applyPreHydrologySiteEnvelopes(unit, heights, 65, 64, 1);
    assert.equal(heights[center], harbor ? 0 : (elevation ?? 12));
    assert.equal(heights[center + 1], elevation ?? 12);
    assert.equal(heights[center - 1], elevation ?? 14);
    assert.equal(locks[center + 1], Number(elevation !== 0));
    assert.equal(heights[0], 12);
    // A fully protected mean disk isolates mean probes from stamping.
    let reads = 0;
    const tracked = new Proxy(heights, {
      get(target, key) {
        if (key === String(center)) reads++;
        return Reflect.get(target, key);
      },
    });
    applyPreHydrologySiteEnvelopes(
      { ...unit, bridges: [{ ...bridge, at: [0, 0] }] },
      tracked,
      65,
      64,
      1,
    );
    assert.equal(reads, Number(elevation === undefined));
  }
}
