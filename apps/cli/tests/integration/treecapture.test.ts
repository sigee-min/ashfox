'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkTreeJson,
  foliage,
  frameStats,
  renderPng,
  writeTree,
  writeGrove,
  type FrameStats,
} from './support/treeframes';

/*
 * #2618 WebGL capture + geometric audit gates for canonical tapered catalog trees:
 * verifies species silhouettes, visible trunk-to-crown attachment (no floating crowns),
 * tapered stem-to-crown proportions, valid leafless deadwood forms (`alpine_snag`),
 * rejection of boxy/untapered/floating negative cases, and grounded alpine slope stands.
 */

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-tree-capture-'));

/** Standalone Studio renders + audit checks: foliated species + valid leafless deadwood snag. */
const testStandaloneSpecies = async (): Promise<void> => {
  const foliated = ['english_oak', 'norway_spruce', 'weeping_willow', 'urban_street_tree'] as const;
  const stats = new Map<string, FrameStats>();
  await Promise.all(
    [...foliated, 'alpine_snag' as const].map(async (id) => {
      const file = writeTree(temp, id);
      const [checked, png] = await Promise.all([
        checkTreeJson(temp, file),
        renderPng(temp, [file]),
      ]);
      assert.equal(
        checked.audit?.passed,
        true,
        `${id} passes tree audit (${JSON.stringify(checked.audit?.hardGates)})`,
      );
      stats.set(id, frameStats(png));
    }),
  );
  for (const id of foliated) {
    const s = stats.get(id)!;
    assert.ok(foliage(s) > 8000, `${id} renders its leaf canopy (${foliage(s)} foliage px)`);
    assert.ok(s.woodPixels > 150, `${id} renders visible tapered trunk/limbs (${s.woodPixels} px)`);
    assert.equal(
      s.trunkToCrownGapRows,
      0,
      `${id} trunk connects cleanly to crown without a floating gap (${s.trunkToCrownGapRows} rows)`,
    );
    assert.ok(
      s.upperCrownMaxWidth > s.lowerTrunkMedianWidth * 1.4,
      `${id} crown (${s.upperCrownMaxWidth}px) spreads wider than lower trunk (${s.lowerTrunkMedianWidth}px)`,
    );
  }
  const aspect = (id: string): number => stats.get(id)!.foliageRows / stats.get(id)!.foliageCols;
  assert.ok(stats.get('norway_spruce')!.counts.teal > 8000, 'norway_spruce keeps conifer needles');
  assert.ok(
    aspect('norway_spruce') > 1.35,
    `norway_spruce stands tall and narrow (${aspect('norway_spruce').toFixed(2)})`,
  );
  assert.ok(
    aspect('weeping_willow') < 1.15,
    `weeping_willow spreads wide (${aspect('weeping_willow').toFixed(2)})`,
  );
  assert.ok(
    aspect('norway_spruce') > aspect('weeping_willow') * 1.45,
    `spruce (${aspect('norway_spruce').toFixed(2)}) and willow (${aspect('weeping_willow').toFixed(2)}) silhouettes stay distinct`,
  );

  // Valid leafless deadwood snag renders a tapered dark wood silhouette with zero foliage.
  const snag = stats.get('alpine_snag')!;
  assert.equal(foliage(snag), 0, 'alpine_snag renders leafless (0 green/teal px)');
  assert.ok(snag.woodPixels > 1200, `alpine_snag renders visible deadwood (${snag.woodPixels} px)`);
  assert.ok(snag.silhouetteRows > 100, `alpine_snag stands upright (${snag.silhouetteRows} rows)`);
  assert.ok(
    snag.upperCrownMaxWidth > snag.lowerTrunkMedianWidth * 1.25,
    `alpine_snag upper forks (${snag.upperCrownMaxWidth}px) branch wider than stem (${snag.lowerTrunkMedianWidth}px)`,
  );
};

/** Negative cases that previously scored 100 must fail the canonical tree audit. */
const testNegativeCases = async (): Promise<void> => {
  const cases: readonly [string, string, string][] = [
    [
      'box_chimney',
      'tree_taper',
      `ashfox 1
structure box_chimney {
  traits { tags = [tree]; } origin_y = -2; seed = 7; density = 1; size = (13b, 16b, 13b);
  palette { bark = oak_log; leaves = oak_leaves; }
  box { from = (5b, 0b, 5b); to = (7b, 8b, 7b); block = bark; }
  canopy { at = (6b, 10b, 6b); radii = (4, 3, 4); block = leaves; density = 85; }
}`,
    ],
    [
      'untapered_pole',
      'tree_taper',
      `ashfox 1
structure untapered_pole {
  traits { tags = [tree]; } origin_y = -2; seed = 7; density = 1; size = (13b, 16b, 13b);
  palette { bark = oak_log; leaves = oak_leaves; }
  limb { from = (6b, -2b, 6b); to = (6b, 9b, 6b); radius = 0.55; end_radius = 0.55; block = bark; }
  canopy { at = (6b, 10b, 6b); radii = (4, 3, 4); block = leaves; density = 85; }
}`,
    ],
    [
      'floating_crown',
      'tree_connected',
      `ashfox 1
structure floating_crown {
  traits { tags = [tree]; } origin_y = -2; seed = 7; density = 1; size = (13b, 16b, 13b);
  palette { bark = oak_log; leaves = oak_leaves; }
  limb { from = (6b, -2b, 6b); to = (6b, 4b, 6b); radius = 0.45; end_radius = 0.2; block = bark; }
  canopy { at = (6b, 12b, 6b); radii = (2, 1.5, 2); block = leaves; density = 85; }
}`,
    ],
  ];
  for (const [name, expectedGate, source] of cases) {
    const file = path.join(temp, `${name}.ashfox`);
    fs.writeFileSync(file, source);
    const checked = await checkTreeJson(temp, file);
    assert.equal(checked.audit?.passed, false, `negative case ${name} must fail audit`);
    const failed = checked.audit?.hardGates.find((g) => g.id === expectedGate);
    assert.equal(failed?.passed, false, `negative case ${name} must trip ${expectedGate}`);
  }
};

/** `canopy`: catalog conifers grounded up a steep slope. */
const testAlpineSlope = async (): Promise<void> => {
  const png = await renderPng(temp, [writeGrove(temp, true), '--view', 'canopy']);
  const slope = frameStats(png);
  assert.ok(
    slope.counts.teal > 35_000,
    `canopy shows grounded conifer stands (${slope.counts.teal})`,
  );
  assert.ok(slope.counts.sky > 1000, 'canopy keeps the ridge sky line');
  assert.ok(
    slope.woodPixels > 200,
    `canopy renders visible tapered conifer trunks (${slope.woodPixels})`,
  );
};

const main = async (): Promise<void> => {
  // The world render first, then the cheap species fan-out: on a saturated CI runner the
  // CPU-bound world compile must not share its unit's cores with four Chrome renders (#539).
  await testAlpineSlope();
  await testStandaloneSpecies();
  await testNegativeCases();
  console.log(
    'tree capture: tapered species silhouettes, leafless snag, negative audit gates and alpine slope passed',
  );
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
