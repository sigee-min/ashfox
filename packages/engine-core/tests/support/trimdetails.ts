import { testStructureCatalog } from '../support/look';
import { testSurfaceCatalog } from './look';
import assert from 'node:assert/strict';
import { TrimProfileRegistry, resolveTrimProfile } from '../../src/index';
import { indexTrimCandidates } from '../../src/compiler/structure/trim/trimCandidates';
import { emitGableWindows } from '../../src/compiler/structure/trim/trimGable';
import {
  collectGableOpenings,
  GableOpenings,
} from '../../src/compiler/structure/trim/gableOpenings';
import type { GableTriangle } from '../../src/compiler/structure/trim/gableChains';
import { DIR_BIT, emitTrimSpecs } from '../../src/compiler/structure/trim/trimEaves';
import { chimneyCapSpecs } from '../../src/compiler/structure/mesh/subvoxelTrim';
import { bareGrid, trimProbe } from './trimprobe';
import { compileOne } from './trimfixture';

export function assertPaneSlots() {
  const grid = bareGrid([9, 5, 1], ['minecraft:oak_planks', 'minecraft:oak_stairs']);
  for (const y of [1, 2, 3]) grid.voxels.set([2, 1, 1, 1, 1, 1, 1, 1, 2], 9 * y);
  const { t } = trimProbe(grid);
  const slopes = indexTrimCandidates(t.ctx).slopes;
  const base = resolveTrimProfile(testStructureCatalog.trim, 'scifi');
  const custom = {
    ...base,
    arch: 'marina',
    slots: {
      ...base.slots,
      opening: { ...base.slots.opening, paneTile: 'sea_mist', paneLayer: 'cutout' as const },
    },
  };
  assert.throws(() => new TrimProfileRegistry(testSurfaceCatalog, [custom]), /Unknown pane tile/);
  const trimProfiles = new TrimProfileRegistry(testSurfaceCatalog, [custom], {
    sea_mist: 'copper_block',
  });
  custom.slots.opening.paneTile = 'changed';
  for (const [profile, tile, layer] of [
    [base, 'scifi_led_cyan', 'emissive'],
    [
      resolveTrimProfile(testStructureCatalog.trim, 'scifi', { accentHex: '#ffaa38' }),
      'scifi_led_amber',
      'emissive',
    ],
    [resolveTrimProfile(testStructureCatalog.trim, 'modern'), 'window_glow', 'opaque'],
    [
      resolveTrimProfile(testStructureCatalog.trim, 'marina', { trimProfiles, trimTile: 'stone' }),
      'sea_mist',
      'cutout',
    ],
  ] as const) {
    const panes: unknown[] = [];
    emitGableWindows(
      {
        ...t,
        profile,
        emitBox: (_, __, spec, key) => {
          if (spec.from[2] === -0.85) panes.push([key, spec.layer]);
          return 1;
        },
      },
      new Map([['north', slopes.get('north')!]]),
    );
    assert.deepEqual(panes, [[tile, layer]]);
  }
}

export function assertPaneIntervals() {
  for (const width of [63, 255]) {
    const { t } = trimProbe(bareGrid([width, 3, 1], ['minecraft:stone']));
    const g: GableTriangle = {
      dir: 'north',
      ax: true,
      v: 0,
      yBase: 0,
      yApex: 2,
      uBase0: 0,
      uBase1: width - 1,
      masonryWall: false,
      rows: [0, 1, 2].map((y) => ({ y, u0: y, u1: width - 1 - y })),
    };
    let probes = 0;
    const panes = collectGableOpenings(t, g, (_, x) => {
      probes++;
      return x % 2 === 0;
    });
    assert.equal(panes.exclusions.length, Math.ceil(width / 2));
    assert.ok(probes <= width * 6);
    for (const row of g.rows)
      for (let u = -1; u <= width; u++) {
        assert.equal(panes.has(u, row.y), u >= row.u0 && u <= row.u1 && u % 2 === 0);
      }
    const feature = new GableOpenings(g);
    feature.addFeature(4, 1, true);
    assert.deepEqual(
      [3, 4, 5].map((u) => feature.has(u, 1)),
      [false, true, false],
    );
    assert.deepEqual(feature.exclusions, [{ u0: 3, u1: 5, y0: 1, y1: 1, authored: false }]);
  }
}

export function chimneyFixture(slab: boolean) {
  return compileOne(`ashfox 1
structure flue {
  density = 2; seed = 1; size = (3b, 7b, 3b);
  palette { brick = "minecraft:bricks"; ${slab ? 'cap = "minecraft:oak_slab[type=bottom]";' : ''} }
  box { from = (1b, 0b, 1b); to = (1b, 3b, 1b); block = brick; }
  ${slab ? 'set { at = (1b, 4b, 1b); block = cap; }' : ''}
}`);
}
export function assertChimneyMasks() {
  const { t } = trimProbe(bareGrid([1, 2, 1], ['minecraft:bricks']));
  for (const slab of [false, true]) {
    const specs = chimneyCapSpecs('bricks', slab);
    const masks: number[] = [];
    const ctx: typeof t = {
      ...t,
      emitBox: (_pos, _sample, _spec, _tile, skip) => masks.push(skip),
    };
    emitTrimSpecs(ctx, [0, 1, 0], specs, DIR_BIT.north);
    const bottom = DIR_BIT.north | DIR_BIT.down;
    assert.deepEqual(
      masks,
      slab ? [bottom | DIR_BIT.up, bottom] : [bottom, bottom | DIR_BIT.up, bottom],
    );
    assert.equal(emitTrimSpecs(ctx, [0, 2, 0], specs), 0);
    assert.equal(chimneyFixture(slab).bakedMesh.trimCount, slab ? 9 : 14);
  }
}
