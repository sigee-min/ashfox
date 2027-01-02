import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { emitRankedSprigs } from '../../src/compiler/structure/mesh/sprigLod';
import { SHADE_LIGHT } from '../../src/compiler/structure/mesh/sprigs';
import { CUBE_FACE_FRAMES } from '../../src/model/scene';
import type { Vec3 } from '../../src/model/identity';
import {
  shapeBoxSpecs,
  isRecessedOpeningShape,
  openingRecessDepth,
} from '../../src/compiler/structure/mesh/subvoxel';
import { describeBlockState } from '../../src/compiler/structure/tiles';
import { registerTest } from '../support/pending';
import { testInteriorLayoutsInGlb } from '../support/interiorglb';
import { assertShowcaseStructureLods } from '../support/structurelod';

// Editable pages draw the sprigs of this recipe from a table. Masks use the page face order.
const assertPageSprigs = () => {
  const dirs = ['west', 'east', 'down', 'up', 'north', 'south'] as const;
  const turned = (mask: number) =>
    (mask & 12) | ((mask & 1) << 4) | ((mask & 2) << 4) | ((mask & 16) >> 3) | ((mask & 32) >> 5);
  const snorm = (n: number, bits: number) =>
    Math.round(n * (2 ** (bits - 1) - 1)) & (2 ** bits - 1);
  const shade = SHADE_LIGHT[0] + SHADE_LIGHT[1];
  // The middle distance drops the near folds. The backing they bare takes over their mean light,
  // as the far meshes do. Only joined crowns count: a cell open to four sides is a thin post.
  const bared: number[] = [];
  const words: number[] = new Array(8).fill(0);
  const spans = [[0, 0, 0, 0]];
  for (let mask = 1; mask < 64; mask++) {
    let [from, yaw] = [mask, 0];
    for (let i = 1, m = mask; i < 4; i++) if ((m = turned(m)) < from) [from, yaw] = [m, 4 - i];
    if (from < mask) {
      const [first, count, , period] = spans[from]!;
      spans.push([first!, count!, yaw, period!]);
      continue;
    }
    const open = dirs.filter((_, i) => mask & (1 << i));
    const bits = open.reduce((sum, dir) => sum | CUBE_FACE_FRAMES[dir].bit, 0);
    const first = words.length / 8;
    for (let variant = 0; variant < 4; variant++) {
      const x = variant * 997;
      const corners: { at: Vec3; n: Vec3; light: number }[] = [];
      const tiers = emitRankedSprigs(
        [x, mask, 0],
        0,
        (...cell) => {
          const at = [cell[0] - x, cell[1] - mask, cell[2]];
          const hidden = open.some((dir) => {
            const { axes, normalSign } = CUBE_FACE_FRAMES[dir];
            return at[axes[0]] === normalSign;
          });
          return hidden ? undefined : { depth: 0 };
        },
        0,
        bits,
        (dx, dy, dz, n, _u, _v, light) => corners.push({ at: [dx, dy, dz], n, light }),
        () => {},
      );
      const order = tiers.flatMap((tier, i) => (i % 2 ? [] : [{ tier, at: 4 * i }]));
      for (const { tier, at } of order.sort((a, b) => b.tier - a.tier)) {
        // Root and tip rows of the two wings, left to right.
        const rows = [0, 1, 5, 3, 2, 6].map((i) => corners[at + i]!);
        const point = ({ at }: (typeof rows)[0]) =>
          at.reduce((sum, v, axis) => sum | (snorm(v, 10) << (10 * axis)), 0);
        const normal = ({ n: [nx, ny, nz] }: (typeof rows)[0]) => {
          const sum = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
          const fold = (a: number, b: number) =>
            ny < 0 ? (1 - Math.abs(b) / sum) * (a < 0 ? -1 : 1) : a / sum;
          return snorm(fold(nx, nz), 8) | (snorm(fold(nz, nx), 8) << 8);
        };
        const light = (i: number) => Math.round(rows[i]!.light * 255);
        if (!tier && (mask & 51) !== 51) bared.push(rows[0]!.light, rows[3]!.light);
        words.push(...rows.map(point), normal(rows[1]!) | (normal(rows[4]!) << 16));
        words.push(light(0) | (light(3) << 8) | (tier << 16));
      }
    }
    const free = turned(mask) === mask ? 4 : turned(turned(mask)) === mask ? 2 : 1;
    spans.push([first, words.length / 8 - first, 0, free]);
  }
  const mean = bared.reduce((sum, light) => sum + light, 0) / bared.length;
  const head = new Float32Array([shade, mean, 24, 28, 0.032, 1.05, 2.2, 0]);
  words.splice(0, 8, ...new Uint32Array(head.buffer));
  const hex = words.map((n) => '0x' + (n >>> 0).toString(16).padStart(8, '0')).join(', ');
  const rows = spans.map((row) => `[${row.join(', ')}]`).join(', ');
  const source = `//! Generated from the crown sprigs of engine-core by lodstructures.test.ts. Do not edit.
/// Eight words per row. The first row holds the light of the closed backing, near and then from
/// the middle distance on, where the near sprigs begin to shrink and end in metres, the wind
/// amplitude and frequency and the scattering power. Every other row is one sprig: left, middle and
/// right of the root, then of the tip, as signed 10-bit parts of a block from the cell centre, the
/// octahedral normals of the root and the tip, and bytes for the light at the root and the tip and
/// the tier.
pub static SPRIGS: [u32; ${words.length}] = [${hex}];
/// First row, rows in all four variants, quarter turns and free turns of each mask of open faces.
pub(crate) const SPANS: [[u16; 4]; 64] = [${rows}];
/// Distance of the closed backing from an open face.
pub(crate) const RECESS: [f32; 2] = [0.33, 0.67];
`;
  const file = path.resolve(__dirname, '../../../library/sdk/voxel-core/src/sprigs.rs');
  const strip = (text: string) => text.replace(/[\s,]/g, '');
  if (process.env.ASHFOX_WRITE_SPRIGS) fs.writeFileSync(file, source);
  assert.equal(strip(fs.readFileSync(file, 'utf8')), strip(source));
};

const assertRecessedDoorAndWindowLodContracts = (
  product: Awaited<ReturnType<typeof assertShowcaseStructureLods>>,
): void => {
  assert.equal(product.kind, 'structure');
  const doorState = product.structure.grid.states.find((s) => s.descriptor.shape === 'door');
  assert.ok(doorState, 'showcase structure exposes a door state');
  const doorBase = {
    ...describeBlockState(doorState),
    doorParts: doorState.descriptor.doorParts ?? {
      panel: 'oak_planks',
      window: 'glass',
      handle: 'gold_block',
      trim: 'dark_oak_planks',
    },
  };
  assert.equal(isRecessedOpeningShape('door'), true);
  assert.equal(isRecessedOpeningShape('pane'), true);
  assert.equal(isRecessedOpeningShape('full'), false);
  const doorOp = {
    room: 'r0',
    kind: 'door' as const,
    wall: 'south' as const,
    side: 'south' as const,
    from: [0, 0, 0] as const,
    to: [0, 1, 0] as const,
  };
  const recess = openingRecessDepth(doorOp, 5.5);
  assert.ok(recess > 0 && recess <= 4, `door recess ${recess} fits reveal band`);
  assert.equal(openingRecessDepth({ ...doorOp, kind: 'window' }, 5.5), 5.5);
  const cases = [
    ['north', 'left', 'lower', false],
    ['east', 'right', 'lower', false],
    ['south', 'left', 'upper', false],
    ['west', 'left', 'lower', false],
    ['west', 'right', 'upper', true],
    ['north', 'left', 'lower', true],
    ['south', 'right', 'lower', true],
  ] as const;
  for (const [facing, hinge, half, open] of cases) {
    const state = { name: 'oak_door', properties: { hinge, half } };
    const desc = { ...doorBase, doorOpen: open };
    const boxes = shapeBoxSpecs(desc, state, facing, false, 'oak_planks');
    assert.ok(boxes.length >= 4, `${facing}/${hinge}/${half}/${open} emits multi-part door`);
    if (!open) {
      const isZ = facing === 'north' || facing === 'south';
      const axis = isZ ? 2 : 0;
      const hiSide = facing === 'north' || facing === 'west';
      for (const b of boxes) {
        if (b.tileOverride === doorBase.doorParts.handle) continue;
        const gap = hiSide ? 16 - b.to[axis] : b.from[axis];
        assert.ok(gap >= recess - 1e-6, `${facing}/${hinge}/${half} leaf overlaps reveal (${gap})`);
      }
    }
    if (half === 'upper') {
      assert.ok(
        boxes.some((b) => b.layer === 'cutout' && b.tileOverride === doorBase.doorParts.window),
        'upper door keeps window cutout',
      );
    }
  }
};

assertPageSprigs();
registerTest(
  assertShowcaseStructureLods(false).then((product) => {
    assertRecessedDoorAndWindowLodContracts(product);
    return testInteriorLayoutsInGlb('nested');
  }),
);
