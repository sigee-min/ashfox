import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  StyleDna,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { resolveInteriorPropJoins } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { NO_JOINS, type JoinEdges } from '../../src/compiler/structure/interior/propsGeo';

const RUSTIC_DNA: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };
const SCIFI_DNA: StyleDna = { arch: 'scifi', furn: 'scifi', mood: 'cyber_neon', organic: 0 };
const GOTHIC_DNA: StyleDna = { arch: 'gothic', furn: 'gothic', mood: 'arcane_dusk', organic: 0 };

const mkProp = (
  id: string,
  kind: InteriorPropKind,
  at: readonly [number, number, number],
  size: readonly [number, number],
  facing: CardinalFacing,
  extra?: Partial<InteriorPropSpec>,
): InteriorPropSpec => ({ id, kind, at, size, facing, ...extra });

const withEdge = (side: keyof JoinEdges): JoinEdges => ({ ...NO_JOINS, [side]: true });

const byPrefix = (boxes: readonly SubVoxelBoxIR[], prefix: string): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => b.id.startsWith(prefix));

const legsOf = (boxes: readonly SubVoxelBoxIR[], id: string) => byPrefix(boxes, `${id}:leg:`);
const stretchersOf = (boxes: readonly SubVoxelBoxIR[], id: string) =>
  byPrefix(boxes, `${id}:stretcher_`);
const feetOf = (boxes: readonly SubVoxelBoxIR[], id: string) => byPrefix(boxes, `${id}:foot_`);
const cheeksOf = (boxes: readonly SubVoxelBoxIR[], id: string) => byPrefix(boxes, `${id}:cheek_`);
const sideArmsOf = (boxes: readonly SubVoxelBoxIR[], id: string) =>
  boxes.filter((b) => b.id.startsWith(`${id}:arm_l:`) || b.id.startsWith(`${id}:arm_r:`));

const boxByTag = (boxes: readonly SubVoxelBoxIR[], id: string, tag: string): SubVoxelBoxIR => {
  const found = boxes.find((b) => b.id.startsWith(`${id}:${tag}:`));
  assert.ok(found, `expected ${id}:${tag} box`);
  return found;
};

const boxCenterAxis = (box: SubVoxelBoxIR, axis: 0 | 2): number =>
  (box.from_16[axis] + box.to_16[axis]) / 32;

const assertUnequalWidthTablesByFacing = (
  facing: CardinalFacing,
  posA: readonly [number, number, number],
  posB: readonly [number, number, number],
  expectedA: JoinEdges,
  expectedB: JoinEdges,
  axis: 0 | 2,
  seamCoord: number,
): void => {
  const a = mkProp('ta', 'table', posA, [2, 1], facing);
  const b = mkProp('tb', 'table', posB, [1, 1], facing);
  assert.deepEqual(resolveInteriorPropJoins([a, b], 'rustic'), [expectedA, expectedB], facing);
  assert.deepEqual(
    resolveInteriorPropJoins([b, a], 'rustic'),
    [expectedB, expectedA],
    `${facing} rev`,
  );
  const compiled = compileInteriorProps([a, b], RUSTIC_DNA, 17);
  const [legsA, legsB] = [legsOf(compiled.boxes, 'ta'), legsOf(compiled.boxes, 'tb')];
  assert.equal(legsA.length, 2, `${facing}: A keeps 2 outer legs`);
  assert.equal(legsB.length, 2, `${facing}: B keeps 2 outer legs`);
  for (const leg of legsA) assert.ok(boxCenterAxis(leg, axis) < seamCoord - 0.5);
  for (const leg of legsB) assert.ok(boxCenterAxis(leg, axis) > seamCoord + 0.5);
};

const testUnequalWidthTablesAllFourFacings = (): void => {
  assertUnequalWidthTablesByFacing(
    'north',
    [2, 1, 2],
    [4, 1, 2],
    withEdge('right'),
    withEdge('left'),
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'south',
    [2, 1, 2],
    [4, 1, 2],
    withEdge('left'),
    withEdge('right'),
    0,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'east',
    [2, 1, 2],
    [2, 1, 4],
    withEdge('right'),
    withEdge('left'),
    2,
    4,
  );
  assertUnequalWidthTablesByFacing(
    'west',
    [2, 1, 2],
    [2, 1, 4],
    withEdge('left'),
    withEdge('right'),
    2,
    4,
  );
};

const testFrontBackTablesAndGeometry = (): void => {
  const cases: readonly [
    CardinalFacing,
    readonly [number, number, number],
    readonly [number, number, number],
    keyof JoinEdges,
    keyof JoinEdges,
  ][] = [
    ['north', [2, 1, 2], [2, 1, 3], 'back', 'front'],
    ['south', [2, 1, 2], [2, 1, 3], 'front', 'back'],
    ['east', [2, 1, 2], [3, 1, 2], 'front', 'back'],
    ['west', [2, 1, 2], [3, 1, 2], 'back', 'front'],
  ];
  for (const [facing, posA, posB, sideA, sideB] of cases) {
    const a = mkProp('fa', 'table', posA, [2, 1], facing);
    const b = mkProp('fb', 'table', posB, [2, 2], facing);
    assert.deepEqual(
      resolveInteriorPropJoins([a, b], 'rustic'),
      [withEdge(sideA), withEdge(sideB)],
      facing,
    );
    const rustic = compileInteriorProps([a, b], RUSTIC_DNA, 5);
    assert.equal(legsOf(rustic.boxes, 'fa').length, 2);
    assert.equal(legsOf(rustic.boxes, 'fb').length, 2);
    assert.equal(
      rustic.boxes.some((box) => box.id.includes(':stretcher_')),
      false,
    );
  }
  const scifiJoined = compileInteriorProps(
    [
      mkProp('sa', 'table', [2, 1, 2], [2, 1], 'north'),
      mkProp('sb', 'table', [2, 1, 3], [2, 1], 'north'),
    ],
    SCIFI_DNA,
    5,
  );
  assert.equal(
    scifiJoined.boxes.some((b) => b.id.startsWith('sb:trim_glow:')),
    false,
  );
};

const testSofaAndTerminalOrientedJoins = (): void => {
  const sofaCases: readonly [
    CardinalFacing,
    readonly [number, number, number],
    keyof JoinEdges,
    keyof JoinEdges,
  ][] = [
    ['north', [4, 1, 2], 'right', 'left'],
    ['south', [4, 1, 2], 'left', 'right'],
    ['east', [2, 1, 4], 'right', 'left'],
    ['west', [2, 1, 4], 'left', 'right'],
  ];
  for (const [facing, posB, sideA, sideB] of sofaCases) {
    const a = mkProp('s1', 'sofa', [2, 1, 2], [2, 1], facing);
    const b = mkProp('s2', 'sofa', posB, [1, 1], facing);
    assert.deepEqual(
      resolveInteriorPropJoins([a, b], 'rustic'),
      [withEdge(sideA), withEdge(sideB)],
      facing,
    );
    const compiled = compileInteriorProps([a, b], RUSTIC_DNA, 9);
    assert.equal(sideArmsOf(compiled.boxes, 's1').length, 1);
    assert.equal(sideArmsOf(compiled.boxes, 's2').length, 1);
  }
  const frontBackSofas = [
    mkProp('sb1', 'sofa', [2, 1, 2], [2, 1], 'east'),
    mkProp('sb2', 'sofa', [3, 1, 2], [2, 1], 'east'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(frontBackSofas, 'rustic'), [NO_JOINS, NO_JOINS]);
  const fbCompiled = compileInteriorProps(frontBackSofas, RUSTIC_DNA, 9);
  assert.equal(sideArmsOf(fbCompiled.boxes, 'sb1').length, 2);
  assert.equal(sideArmsOf(fbCompiled.boxes, 'sb2').length, 2);

  const terms = [
    mkProp('t1', 'terminal', [2, 1, 2], [1, 1], 'south'),
    mkProp('t2', 'console_terminal', [3, 1, 2], [3, 1], 'south'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(terms, 'scifi'), [withEdge('left'), withEdge('right')]);
  const termCompiled = compileInteriorProps(terms, SCIFI_DNA, 3);
  assert.equal(boxByTag(termCompiled.boxes, 't1', 'pedestal_l').to_16[0], 47.4);
  assert.equal(boxByTag(termCompiled.boxes, 't2', 'pedestal_r').from_16[0], 48.6);
};

const testUnequalAuthoredDepthSofasAndTerminals = (): void => {
  const sofaCases: readonly [
    CardinalFacing,
    readonly [number, number],
    readonly [number, number, number],
    0 | 2,
    0 | 2,
    number,
    keyof JoinEdges,
    keyof JoinEdges,
  ][] = [
    ['north', [1, 2], [3, 1, 2], 0, 2, 48, 'right', 'left'],
    ['south', [1, 2], [3, 1, 3], 0, 2, 48, 'left', 'right'],
    ['east', [2, 2], [3, 1, 4], 2, 0, 64, 'right', 'left'],
    ['west', [2, 2], [2, 1, 4], 2, 0, 64, 'left', 'right'],
  ];
  for (const [facing, sizeA, posB, seamAxis, depthAxis, seam16, sideA, sideB] of sofaCases) {
    const a = mkProp('sd1', 'sofa', [2, 1, 2], sizeA, facing);
    const b = mkProp('sd2', 'sofa', posB, [1, 1], facing);
    // East/south flip the local depth inside the larger authored pose.
    if (facing === 'east' || facing === 'south') {
      const unaligned = {
        ...b,
        at: [facing === 'east' ? 2 : 3, 1, facing === 'east' ? 4 : 2],
      } as const;
      assertNoJoinPair(`unaligned authored depth ${facing}`, [a, unaligned]);
    }
    assert.deepEqual(
      resolveInteriorPropJoins([a, b], 'rustic'),
      [withEdge(sideA), withEdge(sideB)],
      facing,
    );
    assert.deepEqual(
      resolveInteriorPropJoins([b, a], 'rustic'),
      [withEdge(sideB), withEdge(sideA)],
      `${facing} rev`,
    );
    const compiled = compileInteriorProps([a, b], RUSTIC_DNA, 9);
    assert.equal(sideArmsOf(compiled.boxes, 'sd1').length, 1, `${facing}: sd1 omits internal arm`);
    assert.equal(sideArmsOf(compiled.boxes, 'sd2').length, 1, `${facing}: sd2 omits internal arm`);
    const [baseA, baseB] = [
      boxByTag(compiled.boxes, 'sd1', 'base'),
      boxByTag(compiled.boxes, 'sd2', 'base'),
    ];
    assert.equal(baseA.to_16[seamAxis], seam16);
    assert.equal(baseB.from_16[seamAxis], seam16);
    assert.equal(baseA.from_16[depthAxis], baseB.from_16[depthAxis]);
    assert.equal(baseA.to_16[depthAxis], baseB.to_16[depthAxis]);
  }
  for (const facing of ['north', 'south'] as const) {
    const t1 = mkProp('td1', 'terminal', [2, 1, 2], [1, 2], facing);
    const t2 = mkProp(
      'td2',
      'console_terminal',
      [3, 1, facing === 'south' ? 3 : 2],
      [1, 1],
      facing,
    );
    if (facing === 'south') {
      const unaligned = { ...t2, at: [3, 1, 2] } as const;
      assert.deepEqual(resolveInteriorPropJoins([t1, unaligned], 'scifi'), [NO_JOINS, NO_JOINS]);
    }
    const exp =
      facing === 'north'
        ? [withEdge('right'), withEdge('left')]
        : [withEdge('left'), withEdge('right')];
    assert.deepEqual(resolveInteriorPropJoins([t1, t2], 'scifi'), exp, `terminal ${facing}`);
    const compiled = compileInteriorProps([t1, t2], SCIFI_DNA, 3);
    const [deskA, deskB] = [
      boxByTag(compiled.boxes, 'td1', 'desk'),
      boxByTag(compiled.boxes, 'td2', 'desk'),
    ];
    assert.equal(deskA.to_16[0], 48);
    assert.equal(deskB.from_16[0], 48);
    assert.equal(deskA.from_16[2], deskB.from_16[2]);
    assert.equal(deskA.to_16[2], deskB.to_16[2]);
    const pedA = boxByTag(compiled.boxes, 'td1', facing === 'north' ? 'pedestal_r' : 'pedestal_l');
    const pedB = boxByTag(compiled.boxes, 'td2', facing === 'north' ? 'pedestal_l' : 'pedestal_r');
    assert.equal(pedA.to_16[0], 47.4);
    assert.equal(pedB.from_16[0], 48.6);
  }
};

const testGothicPewDoesNotJoinUpholsteredSofa = (): void => {
  const rusticMix = [
    mkProp('pew', 'sofa', [2, 1, 2], [2, 1], 'north', { style_override: 'gothic' }),
    mkProp('uph', 'sofa', [4, 1, 2], [1, 1], 'north'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(rusticMix, 'rustic'), [NO_JOINS, NO_JOINS]);
  assert.deepEqual(resolveInteriorPropJoins([rusticMix[1]!, rusticMix[0]!], 'rustic'), [
    NO_JOINS,
    NO_JOINS,
  ]);
  const rusticOut = compileInteriorProps(rusticMix, RUSTIC_DNA, 9);
  assert.equal(cheeksOf(rusticOut.boxes, 'pew').length, 2, 'gothic pew keeps both cheeks');
  assert.equal(sideArmsOf(rusticOut.boxes, 'uph').length, 2, 'rustic sofa keeps both arms');
  assert.equal(feetOf(rusticOut.boxes, 'uph').length, 4, 'rustic sofa keeps all 4 support feet');

  const gothicMix = [
    mkProp('pew_def', 'sofa', [2, 1, 2], [2, 1], 'north'),
    mkProp('uph_ovr', 'sofa', [4, 1, 2], [1, 1], 'north', { style_override: 'rustic' }),
  ];
  assert.deepEqual(resolveInteriorPropJoins(gothicMix, 'gothic'), [NO_JOINS, NO_JOINS]);
  const gothicOut = compileInteriorProps(gothicMix, GOTHIC_DNA, 9);
  assert.equal(cheeksOf(gothicOut.boxes, 'pew_def').length, 2);
  assert.equal(sideArmsOf(gothicOut.boxes, 'uph_ovr').length, 2);
  assert.equal(feetOf(gothicOut.boxes, 'uph_ovr').length, 4);

  const twoPews = [
    mkProp('p1', 'sofa', [2, 1, 2], [2, 1], 'north'),
    mkProp('p2', 'sofa', [4, 1, 2], [1, 1], 'north'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(twoPews, 'gothic'), [NO_JOINS, NO_JOINS]);
  const pewOut = compileInteriorProps(twoPews, GOTHIC_DNA, 9);
  assert.equal(cheeksOf(pewOut.boxes, 'p1').length, 2);
  assert.equal(cheeksOf(pewOut.boxes, 'p2').length, 2);
};

const assertNoJoinPair = (label: string, specs: readonly InteriorPropSpec[]): void => {
  assert.deepEqual(
    resolveInteriorPropJoins(specs, 'rustic'),
    [NO_JOINS, NO_JOINS],
    `${label}: flags`,
  );
  const compiled = compileInteriorProps(specs, RUSTIC_DNA, 11);
  for (const spec of specs) {
    if (spec.kind === 'table') {
      assert.equal(legsOf(compiled.boxes, spec.id).length, 4, `${label}: ${spec.id} keeps 4 legs`);
      assert.equal(
        stretchersOf(compiled.boxes, spec.id).length,
        3,
        `${label}: ${spec.id} keeps stretchers`,
      );
    } else if (spec.kind === 'sofa') {
      assert.equal(
        sideArmsOf(compiled.boxes, spec.id).length,
        2,
        `${label}: ${spec.id} keeps 2 arms`,
      );
    }
  }
};

const testNonContactingAndIncompatiblePairs = (): void => {
  const gapPair = [
    mkProp('fg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('fg2', 'table', [2, 1, 3.02], [1, 1], 'north'),
  ];
  assertNoJoinPair('0.02-block front/back gap', gapPair);
  const gapOut = compileInteriorProps(gapPair, RUSTIC_DNA, 11);
  assert.ok(
    boxByTag(gapOut.boxes, 'fg1', 'top').to_16[2] < boxByTag(gapOut.boxes, 'fg2', 'top').from_16[2],
  );

  assertNoJoinPair('0.02-block side gap', [
    mkProp('sg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('sg2', 'table', [3.02, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('0.001-block front/back gap', [
    mkProp('tg1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('tg2', 'table', [2, 1, 3.001], [1, 1], 'north'),
  ]);
  assertNoJoinPair('0.25-block gap', [
    mkProp('g1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('g2', 'table', [4.25, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('1-block gap', [
    mkProp('h1', 'table', [2, 1, 2], [2, 1], 'east'),
    mkProp('h2', 'table', [2, 1, 5], [1, 1], 'east'),
  ]);
  assertNoJoinPair('opposite-facing tables', [
    mkProp('o1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('o2', 'table', [4, 1, 2], [1, 1], 'south'),
  ]);
  assertNoJoinPair('perpendicular-facing tables', [
    mkProp('p1', 'table', [2, 1, 2], [1, 1], 'north'),
    mkProp('p2', 'table', [3, 1, 2], [1, 1], 'east'),
  ]);
  assertNoJoinPair('opposite-facing sofas', [
    mkProp('sf1', 'sofa', [2, 1, 2], [2, 1], 'north'),
    mkProp('sf2', 'sofa', [4, 1, 2], [1, 1], 'south'),
  ]);
  assertNoJoinPair('mismatched edge span', [
    mkProp('m1', 'table', [2, 1, 2], [2, 2], 'north'),
    mkProp('m2', 'table', [4, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('staggered front/back overlap', [
    mkProp('st1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('st2', 'table', [3, 1, 3], [2, 1], 'north'),
  ]);
  assertNoJoinPair('different elevations', [
    mkProp('y1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('y2', 'table', [4, 1.25, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('different join groups', [
    mkProp('dg1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('dg2', 'sofa', [4, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('diagonal rotation_deg', [
    mkProp('r1', 'table', [2, 1, 2], [1, 1], 'north', { rotation_deg: 30 }),
    mkProp('r2', 'table', [3, 1, 2], [1, 1], 'north'),
  ]);
  assertNoJoinPair('auto_join false on one side', [
    mkProp('aj1', 'table', [2, 1, 2], [2, 1], 'north'),
    mkProp('aj2', 'table', [4, 1, 2], [1, 1], 'north', { auto_join: false }),
  ]);
};

const testFractionalSubvoxelAndCardinalRotationBoundaries = (): void => {
  const fracSpecs = [
    mkProp('fr1', 'table', [37.5 / 16 - 1e-6, 18.5 / 16 - 1e-6, 37.5 / 16 - 1e-6], [2, 1], 'north'),
    mkProp('fr2', 'table', [69.5 / 16 + 1e-6, 18.5 / 16 + 1e-6, 37.5 / 16 + 1e-6], [1, 1], 'north'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(fracSpecs, 'rustic'), [
    withEdge('right'),
    withEdge('left'),
  ]);
  assert.deepEqual(resolveInteriorPropJoins([fracSpecs[1]!, fracSpecs[0]!], 'rustic'), [
    withEdge('left'),
    withEdge('right'),
  ]);

  const rotSpecs = [
    mkProp('rt1', 'table', [2, 1, 2], [1, 1], 'north', { rotation_deg: 90 }),
    mkProp('rt2', 'table', [2, 1, 3], [1, 1], 'east'),
  ];
  assert.deepEqual(resolveInteriorPropJoins(rotSpecs, 'rustic'), [
    withEdge('right'),
    withEdge('left'),
  ]);
};

const testIndexedScaleReciprocity = (): void => {
  const cols = 300;
  const specs: InteriorPropSpec[] = [];
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      specs.push(mkProp(`t_${row}_${col}`, 'table', [col * 2, 1, row], [2, 1], 'north'));
    }
  }
  const t0 = performance.now();
  const joins = resolveInteriorPropJoins(specs, 'rustic');
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 500,
    `indexed join resolution for ${specs.length} props took ${elapsedMs}ms`,
  );
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      assert.deepEqual(joins[row * cols + col], {
        left: col > 0,
        right: col < cols - 1,
        front: row === 1,
        back: row === 0,
      });
    }
  }
};

testUnequalWidthTablesAllFourFacings();
testFrontBackTablesAndGeometry();
testSofaAndTerminalOrientedJoins();
testUnequalAuthoredDepthSofasAndTerminals();
testGothicPewDoesNotJoinUpholsteredSofa();
testNonContactingAndIncompatiblePairs();
testFractionalSubvoxelAndCardinalRotationBoundaries();
testIndexedScaleReciprocity();
console.log('ashfox interior prop neighbor join tests ok');
