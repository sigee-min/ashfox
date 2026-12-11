import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileRoomSurfaceClutter } from '../../src/compiler/structure/interior/clutter';
import {
  CLUTTER_ITEMS,
  CLUTTER_PALETTES,
  SURFACE_FUNCTION_POOLS,
  type ClutterKind,
} from '../../src/compiler/structure/interior/clutterItems';
import type {
  InteriorPropSpec,
  StyleDna,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { materialsForStyle } from '../../src/compiler/structure/interior/propsGeo';

const ALL_KINDS = Object.keys(CLUTTER_ITEMS) as ClutterKind[];

const withClutterRowSpy = <T>(
  fn: () => T,
): { readonly result: T; readonly calls: Readonly<Record<ClutterKind, number>> } => {
  const spies = ALL_KINDS.map((kind) => [kind, mock.method(CLUTTER_ITEMS[kind], 'rows')] as const);
  try {
    const result = fn();
    const calls = Object.fromEntries(
      spies.map(([kind, spy]) => [kind, spy.mock.callCount()]),
    ) as Record<ClutterKind, number>;
    return { result, calls };
  } finally {
    for (const [, spy] of spies) spy.mock.restore();
  }
};

const placedKindsFromBoxes = (boxes: readonly SubVoxelBoxIR[]): Record<string, number> => {
  const seenSlots = new Set<string>();
  const counts: Record<string, number> = {};
  for (const box of boxes) {
    const slotKey = box.id.split(':').slice(0, 2).join(':');
    if (seenSlots.has(slotKey)) continue;
    seenSlots.add(slotKey);
    const kind = box.semantic_tag?.split(':')[2];
    assert.ok(kind, `expected clutter semantic_tag on ${box.id}`);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
};

const testExhaustiveRegistryAndStaticMetadata = (): void => {
  const mat = materialsForStyle('rustic', 'warm_hearth');
  const referenced = new Set<ClutterKind>();
  for (const list of Object.values(CLUTTER_PALETTES)) {
    for (const kind of list) referenced.add(kind);
  }
  for (const list of Object.values(SURFACE_FUNCTION_POOLS)) {
    for (const kind of list) referenced.add(kind);
  }
  assert.equal(referenced.size, ALL_KINDS.length);
  for (const kind of referenced) {
    const desc = CLUTTER_ITEMS[kind];
    assert.ok(desc.size[0] > 0 && desc.size[1] > 0, `positive size for ${kind}`);
    assert.equal(typeof desc.emissive, 'boolean');
    assert.ok(desc.rows(mat).length > 0, `non-empty rows for ${kind}`);
  }
};

const testFilteringAndRejectedFitsBuildZeroGeometry = (): void => {
  const narrowShelf: InteriorPropSpec = {
    id: 'narrow_shf',
    kind: 'shelving',
    at: [1, 1, 1],
    size: [1, 1],
    facing: 'south',
  };
  const scifiDna: StyleDna = {
    arch: 'scifi',
    furn: 'scifi',
    mood: 'cyber_neon',
    organic: 0.6,
  };
  const { result, calls } = withClutterRowSpy(() =>
    compileRoomSurfaceClutter([narrowShelf], new Map([['narrow_shf', 26]]), [], scifiDna, 7),
  );
  assert.equal(result.length, 0, 'narrow shelf cannot fit tool_tray and blocks emissive items');
  const totalCalls = Object.values(calls).reduce((sum, n) => sum + n, 0);
  assert.equal(totalCalls, 0, 'filtering and failed fit checks must build zero geometry');
};

const assertEmissiveLimits = (boxes: readonly SubVoxelBoxIR[], furn: string): void => {
  const emissiveByProp = new Map<string, Set<string>>();
  for (const box of boxes) {
    const [propId = '', slotTag = ''] = box.id.split(':');
    const kind = box.semantic_tag?.split(':')[2] as ClutterKind;
    if (!CLUTTER_ITEMS[kind].emissive) continue;
    assert.ok(
      propId !== 'ns_a' && propId !== 'fp_a' && propId !== 'shf_a',
      `non-emissive surface ${propId} must not place emissive item ${kind}`,
    );
    const slots = emissiveByProp.get(propId) ?? new Set<string>();
    slots.add(slotTag);
    emissiveByProp.set(propId, slots);
  }
  for (const [propId, slots] of emissiveByProp) {
    assert.ok(slots.size <= 1, `${furn}: ${propId} must emit at most one emissive item`);
  }
};

const assertStyleClutterInvariants = (
  props: readonly InteriorPropSpec[],
  surfaceY: ReadonlyMap<string, number>,
  dna: StyleDna,
): void => {
  const first = withClutterRowSpy(() =>
    compileRoomSurfaceClutter(props, surfaceY, [], dna, 42, 'tavern'),
  );
  const second = compileRoomSurfaceClutter(props, surfaceY, [], dna, 42, 'tavern');
  assert.deepEqual(first.result, second, `deterministic output for ${dna.furn}`);
  assert.ok(first.result.length > 0, `expected clutter boxes for ${dna.furn}`);

  const placedByKind = placedKindsFromBoxes(first.result);
  for (const kind of ALL_KINDS) {
    assert.equal(
      first.calls[kind],
      placedByKind[kind] ?? 0,
      `${dna.furn}: rows() calls for ${kind} must match placed count`,
    );
  }
  assertEmissiveLimits(first.result, dna.furn);
};

const testPlacedItemsBuildOnlyOwnDraftsAndPreserveEmissiveLimits = (): void => {
  const props: readonly InteriorPropSpec[] = [
    { id: 'tbl_a', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'south' },
    { id: 'ctr_a', kind: 'counter', at: [5, 1, 2], size: [2, 1], facing: 'east' },
    { id: 'ns_a', kind: 'nightstand', at: [1, 1, 5], size: [1, 1], facing: 'south' },
    { id: 'fp_a', kind: 'fireplace', at: [4, 1, 6], size: [2, 1], facing: 'north' },
    { id: 'term_a', kind: 'terminal', at: [7, 1, 5], size: [2, 1], facing: 'west' },
    { id: 'shf_a', kind: 'shelving', at: [9, 1, 2], size: [2, 1], facing: 'south' },
  ];
  const surfaceY = new Map(props.map((p) => [p.id, 28]));
  const styles: readonly StyleDna[] = [
    { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0.7 },
    { arch: 'scifi', furn: 'scifi', mood: 'cyber_neon', organic: 0.4 },
    { arch: 'gothic', furn: 'gothic', mood: 'arcane_dusk', organic: 0.6 },
    { arch: 'desert', furn: 'desert', mood: 'sunbaked_ochre', organic: 0.5 },
    { arch: 'japanese', furn: 'japanese', mood: 'zen_daylight', organic: 0.5 },
    { arch: 'modern', furn: 'modern', mood: 'minimal_bright', organic: 0.2 },
  ];
  for (const dna of styles) assertStyleClutterInvariants(props, surfaceY, dna);
};

testExhaustiveRegistryAndStaticMetadata();
testFilteringAndRejectedFitsBuildZeroGeometry();
testPlacedItemsBuildOnlyOwnDraftsAndPreserveEmissiveLimits();
console.log('ashfox lazy clutter lookup tests ok');
