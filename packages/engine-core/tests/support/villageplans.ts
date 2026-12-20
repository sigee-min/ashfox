import assert from 'node:assert/strict';
import { parseWorldSource } from '../../src/project/world';
import { WORLD_SETTLEMENT_TIERS, WORLD_VILLAGE_PLANS } from '../../src/project/world/contract';
import { VILLAGE_TREE_IMPORTS, compileTestWorld } from './world';

/** A flat 128u test terrain with one temperate region and no hydrology. */
export const FLAT_TEST_TERRAIN = `terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 120; elevation = 14; climate = temperate; blend = 10; }`;

const layoutOf = (tier: string, plan: string): string => {
  const src = `ashfox 1\nworld plan_probe { ${VILLAGE_TREE_IMPORTS} ${FLAT_TEST_TERRAIN}
  settlement v { at = (0, 0); radius = 44; tier = ${tier}; plan = ${plan}; flatten { falloff_radius = 8; elevation = 14; } } }`;
  const village = compileTestWorld(parseWorldSource(src, 'plan_probe.ashfox')).settlements[0]!
    .village!;
  assert.equal(village.plan, plan, `${tier} keeps its authored plan`);
  return JSON.stringify(village.lanes.map((l) => l.points));
};

/**
 * Settlement tiers split by compile cost: `cities` (walled_city, metropolis) lay out the
 * largest plans, so they check in their own unit; the two groups cover every tier once.
 */
const TIER_GROUPS = {
  settlements: WORLD_SETTLEMENT_TIERS.slice(0, 3),
  cities: WORLD_SETTLEMENT_TIERS.slice(3),
} as const;

/** Every tier of `group` lays out each village plan differently and keeps it. */
export const assertTierPlanShapes = (group: keyof typeof TIER_GROUPS): void => {
  for (const tier of TIER_GROUPS[group]) {
    const layouts = new Set(WORLD_VILLAGE_PLANS.map((plan) => layoutOf(tier, plan)));
    assert.equal(layouts.size, WORLD_VILLAGE_PLANS.length, `${tier} draws each plan differently`);
  }
};
