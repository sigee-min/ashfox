import assert from 'node:assert/strict';
import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { solveSite } from '../../src/compiler/world/dressing/solveSite';
import { zoneItems } from '../../src/compiler/world/dressing/selection';
import { testWorldAmbient } from '../support/look';
import { makeCtx } from '../support/dressing';

const source = `ashfox 1
module kits {
  export design Supply : dressing_kit {
    zone = yard;
    when = { tags = { any = [dwelling]; }; tier = (1, 3); };
    items = [
      { query = { all = [crates]; }; at = wall; spacing = 2.5m; chance = 0.4; },
      { asset = village_woodpile; at = corner; count = (0, 1); },
    ];
    budget = { per_site = 1; };
  }
  export design Local : dressing_theme { kits = [Supply]; }
}`;
const read = (text: string) =>
  testWorldAmbient('local.ashfox', new Map([['library/std/world/dressing/kits.ashfox', text]]));
const { kits } = read(source);
const { env, village } = makeCtx();
const site = {
  env: { ...env, kits },
  village: { ...village, theme: { ...village.theme, dressing: [...kits.keys()] } },
};
const items = zoneItems(site, 'yard', ['dwelling']);
assert.equal(items.length, 1);
assert.equal(items[0]!.asset, 'village_crates');
assert.equal(items[0]!.spacing, 2.5);
assert.deepEqual(zoneItems(site, 'yard', ['workshop']), []);
assert.deepEqual(
  zoneItems({ ...site, village: { ...site.village, tier: 'metropolis' } }, 'yard', ['dwelling']),
  [],
);
assert.deepEqual([...kitReferences(kits).fixtures], ['village_crates', 'village_woodpile']);
for (const [before, after, error] of [
  ['[Supply]', '[Supply, Supply]', /Repeated dressing kit/],
  ['(0, 1)', '(2, 1)', /Invalid dressing range/],
  ['[crates]', '[no_inventory]', /no matching fixture/],
  ['at = wall;', 'at = wall; mount = span;', /span mounts/],
  ['query =', 'asset = village_crates; query =', /one asset or query/],
] as const)
  assert.throws(() => read(source.replace(before, after)), error);

const repeated = read(
  source.replace('chance = 0.4', 'count = (4, 4)').replace('per_site = 1', 'per_site = 3'),
);
const [request] = zoneItems({ ...site, env: { ...env, kits: repeated.kits } }, 'yard', [
  'dwelling',
]);
assert.deepEqual(request!.count, [3, 3]);
const accepted: number[] = [];
const cells = [0, 1, 2, 3.5, 5, 6, 9].map((x) => ({ at: [x, 0] as const, facingDeg: 90 }));
assert.equal(
  solveSite(request!)(
    cells,
    (available) => {
      for (const pose of available) {
        if (pose.at[0] === 0) continue;
        accepted.push(pose.at[0]);
        return pose;
      }
      return null;
    },
    Infinity,
  ),
  3,
);
assert.deepEqual(accepted, [1, 3.5, 6]);

// Two groups of candidate cells share one site budget and the last accepted location.
const group = solveSite(request!);
const first = (poses: Iterable<import('../../src/compiler/world/village/propSite').PropPose>) =>
  poses[Symbol.iterator]().next().value ?? null;
assert.equal(group(cells.slice(0, 3), first, Infinity), 1);
assert.equal(group(cells.slice(2), first, Infinity), 2);
assert.equal(group(cells.slice(-1), first), 0);
assert.deepEqual(items[0]!.count, [1, 1]);
