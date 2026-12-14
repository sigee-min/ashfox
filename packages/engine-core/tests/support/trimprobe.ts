import { testStructureCatalog } from '../support/look';
import { cell } from './blocks';
import { isOpeningCell, openingsAt } from '../../src/compiler/structure/openingIndex';
import { collectGableOpenings } from '../../src/compiler/structure/trim/gableOpenings';
import assert from 'node:assert/strict';
import { emitEntryCanopies } from '../../src/compiler/structure/trim/trimCanopy';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import { emitFacadeAccents } from '../../src/compiler/structure/trim/trimAccents';
import { emitTimberBayFraming } from '../../src/compiler/structure/trim/trimFraming';
import { emitTrimBoxes } from '../../src/compiler/structure/trim/trim';
import { publishReadonly } from '../../src/readonlyBuffer';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type { TrimCtx, V3 } from '../../src/compiler/structure/trim/context';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import { compileOne, makeBuildingSource } from './trimfixture';

export const fixture = compileOne(
  makeBuildingSource('probe', 'rustic', 'gable', 'minecraft:stone', 'minecraft:oak_log[axis=y]'),
).grid;

export const trimProbe = (draft: Omit<StructureGrid, 'voxels'> & { voxels: Int32Array }) => {
  const grid = { ...draft, voxels: publishReadonly(draft.voxels) };
  const boxes: { p: V3; from: V3; to: V3; tile: string }[] = [];
  const t: TrimCtx = {
    ctx: {
      grid,
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY: grid.size[1],
    },
    profile: resolveTrimProfile(testStructureCatalog.trim, 'medieval'),
    emitStrut: () => 0,
    emitBox: (p, _, spec, tile) => {
      boxes.push({ p, from: [...spec.from], to: [...spec.to], tile });
      return 1;
    },
  };
  return { t, boxes };
};

export const bareGrid = (size: V3, states: string[]) => {
  const length = size[0] * size[1] * size[2];
  return {
    ...fixture,
    size,
    states: ['minecraft:air', ...states].map(cell),
    voxels: new Int32Array(length),
    customTags: new Array<string | null>(length).fill(null),
    rooms: [],
    interiors: [],
    openings: [],
    floors: [],
  };
};

export const baseProbe = (n: number, offset = 0, hole = false, oct = false) => {
  const grid = bareGrid([n + offset, 2, n], ['minecraft:stone']);
  for (let z = 0; z < n; z++)
    grid.voxels.fill(1, z * (n + offset) + offset, (z + 1) * (n + offset));
  const clear = (x: number, z: number) => {
    grid.voxels[z * (n + offset) + offset + x] = 0;
  };
  if (hole) clear(Math.floor(n / 2), Math.floor(n / 2));
  if (oct) for (const x of [0, n - 1]) for (const z of [0, n - 1]) clear(x, z);
  const room = {
    ...fixture.rooms[0]!,
    from: [offset, 0, 0] as const,
    to: [offset + n - 1, 1, n - 1] as const,
    shape: oct ? ('octagon' as const) : undefined,
  };
  return trimProbe({ ...grid, rooms: [room, { ...room }] });
};

export function assertHeaderContacts(arch: string) {
  const profile = resolveTrimProfile(testStructureCatalog.trim, arch);
  const { slots } = profile;
  for (const opening of [
    slots.opening,
    { ...slots.opening, headerDepth: 3.75, headerStyle: 'timber_lintel' as const },
  ]) {
    const grid = bareGrid([1, 3, 2], ['minecraft:stone']);
    grid.voxels[5] = 1;
    const { t, boxes } = trimProbe({
      ...grid,
      openings: [{ kind: 'door', room: 'entry', wall: 'north', from: [0, 0, 1], to: [0, 1, 1] }],
    });
    const ctx = { ...t, profile: { ...profile, slots: { ...slots, opening } } };
    emitWindowAndDoorTrims(ctx);
    const [lower, upper] = boxes.splice(0);
    assert.ok(lower && upper, arch);
    assert.deepEqual(lower.p, [0, 2, 1]);
    assert.deepEqual(upper.p, lower.p);
    assert.ok(lower.to[1] > 0 && upper.to[1] > lower.to[1]);
    assert.equal(lower.from[2], -opening.headerDepth);
    assert.equal(lower.to[1], upper.from[1]);
    emitEntryCanopies(ctx);
    const arms = boxes.filter((b) => b.from[0] === 0.5 && b.to[0] === 3);
    for (const arm of arms) assert.deepEqual(arm.p, upper.p);
    if (slots.canopy.style === 'none') assert.equal(arms.length, 0);
    else if (slots.canopy.style === 'flat_cantilever') {
      assert.equal(arms.length, 1);
      assert.equal(arms[0]!.from[1], upper.to[1], arch);
    } else {
      assert.equal(arms.length, 2);
      assert.equal(arms[0]!.to[2], upper.from[2], arch);
      assert.equal(arms[1]!.to[2], lower.from[2], arch);
      assert.equal(arms[0]!.from[1], upper.from[1]);
      assert.equal(arms[1]!.to[1], lower.to[1]);
    }
  }
}

export function assertCorbels() {
  const grid = bareGrid([7, 4, 1], ['minecraft:stone']);
  for (const x of [0, 3]) {
    grid.voxels[14 + x] = 1;
    grid.voxels[8 + x] = 1;
  }
  const { t, boxes } = trimProbe({
    ...grid,
    floors: [{ name: 'upper', y: 2, height: 2 }],
    openings: [{ kind: 'arch', room: 'a', wall: 'north', from: [0, 1, 0], to: [0, 1, 0] }],
  });
  emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
  assert.ok(boxes.some((b) => b.from[1] === 9 && b.to[1] === 16 && b.p[1] === 1 && b.p[0] === 3));
  assert.ok(!boxes.some((b) => b.from[1] === 9 && b.to[1] === 16 && b.p[1] === 1 && b.p[0] === 0));
}

export function assertTrimRuns() {
  for (const tiles of [
    ['stone', 'bricks'],
    ['bricks', 'stone'],
  ]) {
    const grid = bareGrid(
      [6, 5, 1],
      ['minecraft:stone', 'minecraft:oak_stairs[facing=south,half=bottom]'],
    );
    grid.voxels.fill(1, 12, 18);
    grid.voxels.fill(2, 24);
    const room = fixture.interiors![0]!;
    const interiors = tiles.map((trim_tile, i) => ({
      ...room,
      room_id: String(i),
      input: {
        ...room.input,
        bounds_from: [3 * i, 0, 0] as const,
        bounds_to: [3 * i + 2, 4, 0] as const,
        architecture: { ...room.input.architecture, trim_tile },
      },
    }));
    const { t, boxes } = trimProbe({
      ...grid,
      interiors,
      floors: [
        { name: 'base', y: 0, height: 2 },
        { name: 'top', y: 2, height: 2 },
      ],
    });
    emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
    for (const y of [2, 4]) {
      const runs = boxes.filter(
        (b) => b.p[1] === y && b.from[2] < 0 && b.to[0] - b.from[0] >= 48 && tiles.includes(b.tile),
      );
      assert.deepEqual(
        runs.map((b) => b.tile),
        tiles,
      );
      assert.equal(runs[0]!.to[0], 48);
      assert.equal(runs[1]!.from[0], 0);
    }
  }
}

export function assertCustomTrim() {
  for (const state of ['minecraft:oak_stairs[facing=south,half=bottom]', 'minecraft:bricks']) {
    for (const alias of [null, 'unseen']) {
      const grid = bareGrid([1, 6, 1], [state]);
      grid.voxels.fill(1, 1, 4);
      grid.customTags.fill(alias);
      const { t, boxes } = trimProbe(grid);
      emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
      assert.equal(boxes.length > 0, alias === null, state);
    }
  }
}

function assertStackedOpenings(n: number) {
  const grid = bareGrid([6, 2 * n + 2, 5], ['minecraft:oak_planks']);
  grid.voxels.fill(1);
  const room = { ...fixture.rooms[0]!, from: [0, 0, 0] as const, to: [5, n + 1, 4] as const };
  let reads = 0;
  const window = { kind: 'window', room: room.name, wall: 'north' } as const;
  const stacked = Array.from({ length: n }, (_, i) => {
    const y = n + 2 + i;
    const from = [2, y, 0] as const;
    Object.defineProperty(from, 1, {
      get() {
        reads++;
        return y;
      },
    });
    return { ...window, from, to: [2, y, 0] as const };
  });
  const openings = [...stacked, { ...window, from: [3, 1, 0] as const, to: [4, 2, 0] as const }];
  const { t, boxes } = trimProbe({ ...grid, rooms: [room], openings });
  assert.ok(isOpeningCell(openings, 2, n + 2, 0));
  reads = 0;
  emitTimberBayFraming(t);
  assert.ok(boxes.some(({ p, to }) => p[0] === 2 && p[2] === 0 && to[1] === n * 16));
  for (let y = 1; y <= n; y += 2) {
    const panes = collectGableOpenings(
      t,
      {
        dir: 'north',
        ax: true,
        v: 0,
        yBase: y,
        yApex: y + 1,
        uBase0: 0,
        uBase1: 5,
        masonryWall: false,
        rows: [y, y + 1].map((height) => ({ y: height, u0: 0, u1: 5 })),
      },
      () => false,
    );
    assert.equal(panes.exclusions.length, y === 1 ? 1 : 0);
  }
  assert.equal(reads, 0);
}

function assertOpeningRanges() {
  const spans = [
    { wall: 'north', from: [-2, 3, -1], to: [1, 4, -1] },
    { wall: 'east', from: [-1, -2, -2], to: [-1, 0, 2] },
    { wall: 'north', from: [-1, -1, -1], to: [0, 1, -1] },
  ] as const;
  for (let start = -3; start <= 5; start++) {
    for (let end = start; end <= 5; end++) {
      const expected = spans.flatMap(({ from, to }, i) =>
        from[1] <= end && to[1] >= start ? [i] : [],
      );
      assert.deepEqual(
        openingsAt(spans, -1, -1, start, end).map((s) => s.order),
        expected,
      );
      if (start === end) assert.equal(isOpeningCell(spans, -1, start, -1), expected.length > 0);
    }
  }
}

export function assertOpeningIndex() {
  assertOpeningRanges();
  for (const n of [22, 44]) assertStackedOpenings(n);
  for (const n of [4, 8]) {
    const grid = bareGrid([n * 6, 5, 5], ['minecraft:oak_planks']);
    grid.voxels.fill(1);
    let reads = 0;
    const rooms = Array.from({ length: n }, (_, i) => ({
      ...fixture.rooms[0]!,
      name: String(i),
      from: [6 * i, 0, 0] as const,
      to: [6 * i + 4, 4, 4] as const,
    }));
    const openings = rooms.map(({ from: [x] }) => ({
      kind: 'window' as const,
      room: 'neighbor',
      wall: 'north' as const,
      get from() {
        reads++;
        return [x + 2, 1, 0] as const;
      },
      to: [x + 2, 2, 0] as const,
    }));
    const { t, boxes } = trimProbe({ ...grid, rooms, openings });
    emitTimberBayFraming(t);
    const rails = boxes.filter((b) => b.from[2] < 0 && b.from[1] === 13 && b.p[1] === 1);
    assert.equal(rails.length, 2 * n);
    boxes.length = 0;
    emitFacadeAccents(t);
    assert.ok(boxes.length > 0);
    assert.ok(!boxes.some((b) => b.p[1] === 0 && b.from[2] < 0));
    assert.ok(reads <= n * 3);
  }
}
