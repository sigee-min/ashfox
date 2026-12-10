import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compileWorld } from '../../src/compiler/world';
import {
  planBoulevard,
  type BoulevardSection,
  type BoulevardTerrainInput,
} from '../../src/compiler/world/village/boulevard/plan';
import { gridCellIndex, type VillageTerrainEnv } from '../../src/compiler/world/village/contract';
import { stampBoulevardPaving } from '../../src/compiler/world/village/boulevardPaving';
import {
  CIVIL_REGIME_PROFILES,
  URBAN_ROAD_SURFACE_CODES,
} from '../../src/compiler/world/village/regime';
import { parseWorldSource, WorldInputError } from '../../src/project/world';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const makeWorldSource = (boulevardBody: string, size = 256): string => `ashfox 1
world boulevard_test {
  outputs = [glb];
  terrain {
    size = ${size}u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -16;
    edge = landlocked;
    seed = 501;
    erosion { hydraulic = 0.2; thermal = 0.2; }
    hydrology { rivers = 0; lakes = false; }
  }
  region flat_cbd {
    landform = continent;
    at = (0, 0);
    radius = ${Math.round(size * 0.45)};
    elevation = 20;
    climate = temperate;
    blend = 16;
    coastal_plain = 0.98;
    ruggedness = 0.02;
  }
  boulevard main_ave {
${boulevardBody}
  }
}
`;

const expectWorldError = (src: string, expectedCode: string, label: string): void => {
  assert.throws(
    () => parseWorldSource(src, 'boulevard.ashfox'),
    (err: unknown) => {
      assert.ok(err instanceof WorldInputError, `${label}: expected WorldInputError`);
      assert.equal(err.detail.code, expectedCode, `${label}: expected ${expectedCode}`);
      assert.ok(err.detail.span !== undefined, `${label}: expected source span`);
      assert.ok(err.detail.span.start.line >= 1, `${label}: expected valid line number`);
      return true;
    },
    `${label}: expected parse failure`,
  );
};

const testGrammarValidation = (): void => {
  const parsed = parseWorldSource(
    makeWorldSource(`
      from = (0, -100);
      to = (0, 100);
      lanes = 6;
      lane_width = 3.25;
      median = planted;
      median_width = 3.0;
      sidewalk_width = 5.5;
      tree_pitch = 9.0;
      crossings = [140, 60];
      frontage_setback = 2.0;
    `),
    'boulevard.ashfox',
  );
  assert.equal(parsed.boulevards.length, 1);
  assert.deepEqual(parsed.boulevards[0]!.crossings, [60, 140]);
  assert.equal(Object.isFrozen(parsed.boulevards), true);

  const invalidCases: readonly (readonly [string, string, string])[] = [
    ['from = (0, -80); to = (0, 80); lanes = 6; bogus = 1;', 'world.syntax', 'unknown key'],
    ['from = (0, -80); to = (0, 80); lanes = 6; lanes = 8;', 'world.syntax', 'duplicate key'],
    ['to = (0, 80); lanes = 6;', 'world.syntax', 'missing from'],
    ['from = (0, -80); lanes = 6;', 'world.syntax', 'missing to'],
    ['from = (0, -80); to = (0, 80);', 'world.syntax', 'missing lanes'],
    ['from = (0, 0); to = (0, 0); lanes = 6;', 'world.syntax', 'zero length'],
    ['from = (0, -80); to = (0, 80); lanes = 4;', 'world.syntax', 'lanes 4'],
    ['from = (0, -80); to = (0, 80); lanes = 7;', 'world.syntax', 'lanes 7'],
    ['from = (0, -80); to = (0, 80); lanes = 10;', 'world.syntax', 'lanes 10'],
    ['from = (0, -80); to = (0, 80); lanes = 6; median = concrete;', 'world.syntax', 'bad median'],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; median_width = 1.5;',
      'world.syntax',
      'median_width low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; median_width = 4.5;',
      'world.syntax',
      'median_width high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; sidewalk_width = 4.5;',
      'world.syntax',
      'sidewalk low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; sidewalk_width = 6.5;',
      'world.syntax',
      'sidewalk high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; tree_pitch = 7.5;',
      'world.syntax',
      'tree_pitch low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; tree_pitch = 10.5;',
      'world.syntax',
      'tree_pitch high',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; frontage_setback = -0.5;',
      'world.syntax',
      'setback low',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; frontage_setback = 3.5;',
      'world.syntax',
      'setback high',
    ],
    ['from = (0, -80); to = (0, 80); lanes = 6; crossings = [0];', 'world.syntax', 'crossing at 0'],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; crossings = [160];',
      'world.syntax',
      'crossing at end',
    ],
    [
      'from = (0, -80); to = (0, 80); lanes = 6; crossings = [80, 80];',
      'world.syntax',
      'dup crossing',
    ],
    ['from = (0, -200); to = (0, 80); lanes = 6;', 'world.bounds', 'out of world bounds'],
  ];
  for (const [body, code, label] of invalidCases) {
    expectWorldError(makeWorldSource(body, 256), code, label);
  }
};

const assertNoSlotOverlaps = (section: BoulevardSection, treePitch: number): void => {
  const curbOffset = section.sidewalks[0].curbOffset;
  const outerOffset = section.sidewalks[0].outerOffset;
  const items: { side: string; lo: number; hi: number; id: string }[] = [];
  for (const pit of section.treePits) {
    const absOff = Math.abs(pit.offset);
    const half = pit.size * 0.5;
    assert.ok(absOff - half >= curbOffset, `${pit.id} overlaps carriageway/median`);
    assert.ok(absOff + half <= outerOffset, `${pit.id} exceeds sidewalk`);
    for (const c of section.crossings) {
      assert.ok(
        Math.abs(pit.station - c.station) >= 6.0,
        `${pit.id} overlaps crossing ${c.station}`,
      );
    }
    items.push({ side: pit.side, lo: pit.station - half, hi: pit.station + half, id: pit.id });
  }
  for (const slot of section.furnitureSlots) {
    const absOff = Math.abs(slot.offset);
    assert.ok(absOff - slot.halfWidth >= curbOffset, `${slot.id} overlaps carriageway/median`);
    assert.ok(absOff + slot.halfWidth <= outerOffset, `${slot.id} exceeds sidewalk`);
    for (const c of section.crossings) {
      assert.ok(
        Math.abs(slot.station - c.station) >= 6.0,
        `${slot.id} overlaps crossing ${c.station}`,
      );
    }
    items.push({
      side: slot.side,
      lo: slot.station - slot.halfLength,
      hi: slot.station + slot.halfLength,
      id: slot.id,
    });
  }
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i]!;
      const b = items[j]!;
      if (a.side !== b.side) continue;
      assert.ok(a.hi <= b.lo || b.hi <= a.lo, `slot overlap between ${a.id} and ${b.id}`);
    }
  }
  for (const side of ['left', 'right'] as const) {
    const sidePits = section.treePits.filter((p) => p.side === side);
    assert.ok(sidePits.length >= 6, `expected >= 6 tree pits on ${side}`);
    let matchedPitchCount = 0;
    for (let i = 1; i < sidePits.length; i += 1) {
      const gap = sidePits[i]!.station - sidePits[i - 1]!.station;
      if (Math.abs(gap - treePitch) <= 0.5) matchedPitchCount += 1;
      else assert.ok(gap >= treePitch * 1.5, `unexpected non-pitch gap ${gap}`);
    }
    assert.ok(matchedPitchCount >= 4, `expected regular tree_pitch spacing on ${side}`);
  }
};

const testPlannerDeterminismAndSlopes = (): void => {
  const unit = parseWorldSource(
    makeWorldSource(`
      from = (-100, 0);
      to = (100, 0);
      lanes = 8;
      lane_width = 3.25;
      median = guardrail;
      median_width = 2.5;
      sidewalk_width = 6.0;
      tree_pitch = 8.5;
      crossings = [60, 140];
      frontage_setback = 1.5;
    `),
    'det.ashfox',
  );
  const gridSize = 257;
  const heights = new Float32Array(gridSize * gridSize);
  for (let gz = 0; gz < gridSize; gz += 1) {
    for (let gx = 0; gx < gridSize; gx += 1) {
      heights[gz * gridSize + gx] = 10 + Math.sin(gx * 0.08) * 18;
    }
  }
  const terrain: BoulevardTerrainInput = { heights, gridSize, size: 256, cellSize: 1, seaLevel: 0 };
  const a = planBoulevard(unit.boulevards[0]!, terrain, 42);
  const b = planBoulevard(unit.boulevards[0]!, terrain, 42);
  assert.equal(JSON.stringify(a), JSON.stringify(b), 'planBoulevard must be byte-deterministic');
  assert.equal(Object.isFrozen(a), true);
  assert.equal(Object.isFrozen(a.carriageways), true);
  assert.equal(Object.isFrozen(a.treePits), true);
  assert.equal(Object.isFrozen(a.furnitureSlots), true);
  assert.equal(a.sidewalks[0].curbHeightM, CIVIL_REGIME_PROFILES.modern_urban.curbHeightM);
  for (let i = 1; i < a.gradeProfile.length; i += 1) {
    const ds = a.gradeProfile[i]!.station - a.gradeProfile[i - 1]!.station;
    const slope = Math.abs(a.gradeProfile[i]!.y - a.gradeProfile[i - 1]!.y) / ds;
    assert.ok(
      slope <= CIVIL_REGIME_PROFILES.modern_urban.maxRoadSlope + 1e-6,
      `grade slope ${slope} exceeded modern_urban maxRoadSlope`,
    );
  }
  assertNoSlotOverlaps(a, 8.5);
};

const sampleSurfaceAt = (
  hf: ReturnType<typeof compileWorld>['heightfield'],
  wx: number,
  wz: number,
): number => {
  const half = hf.size * 0.5;
  const gx = Math.round((wx + half) / hf.cellSize);
  const gz = Math.round((wz + half) / hf.cellSize);
  return hf.roadSurface[gz * hf.gridSize + gx]!;
};

const testCrossSectionStampingVariants = (): void => {
  const variants = [
    { lanes: 6 as const, median: 'planted' as const, medianW: 3.0, swW: 5.0, pitch: 9.0 },
    { lanes: 8 as const, median: 'guardrail' as const, medianW: 2.5, swW: 6.0, pitch: 8.0 },
  ];
  for (const v of variants) {
    const src = makeWorldSource(`
      from = (0, -100);
      to = (0, 100);
      lanes = ${v.lanes};
      lane_width = 3.25;
      median = ${v.median};
      median_width = ${v.medianW};
      sidewalk_width = ${v.swW};
      tree_pitch = ${v.pitch};
      crossings = [100];
      frontage_setback = 1.0;
    `);
    const prod = compileWorld(parseWorldSource(src, 'variant.ashfox'));
    assert.equal(prod.boulevards.length, 1);
    const sec = prod.boulevards[0]!;
    assert.equal(sec.carriageways.length, v.lanes);
    assert.equal(sec.median.width, v.medianW);
    assert.equal(sec.sidewalks[0].width, v.swW);
    assertNoSlotOverlaps(sec, v.pitch);

    const hf = prod.heightfield;
    const medianCode = sampleSurfaceAt(hf, 0, -40);
    assert.equal(
      medianCode,
      v.median === 'planted'
        ? URBAN_ROAD_SURFACE_CODES.medianPlanted
        : URBAN_ROAD_SURFACE_CODES.medianCurb,
    );
    const medHalf = v.medianW * 0.5;
    assert.equal(sampleSurfaceAt(hf, medHalf + 0.4, -40), URBAN_ROAD_SURFACE_CODES.laneSolid);
    assert.equal(
      sampleSurfaceAt(hf, medHalf + 3.25, -40),
      URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
    );
    assert.equal(sampleSurfaceAt(hf, medHalf + 2.0, 0), URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk);
    assert.equal(sampleSurfaceAt(hf, -(medHalf + 2.0), -3.5), URBAN_ROAD_SURFACE_CODES.stopBar);
    assert.equal(sampleSurfaceAt(hf, medHalf + 2.0, 3.5), URBAN_ROAD_SURFACE_CODES.stopBar);
    const curbOff = medHalf + (v.lanes / 2) * 3.25;
    assert.equal(sampleSurfaceAt(hf, curbOff + 0.5, -40), URBAN_ROAD_SURFACE_CODES.curbStone);
    assert.equal(
      sampleSurfaceAt(hf, curbOff + v.swW - 1.0, -40),
      URBAN_ROAD_SURFACE_CODES.sidewalkPaver,
    );
  }
};

const testMultipleBoulevardsAcrossAxes = (): void => {
  const body = (from: string, to: string): string => `
      from = ${from};
      to = ${to};
      lanes = 6;
      median = planted;
      median_width = 3.0;
      sidewalk_width = 5.5;
      crossings = [60];
  `;
  const src = makeWorldSource(
    `${body('(-100, -80)', '(20, -80)')}
  }
  boulevard reversed_ave {
${body('(70, 100)', '(70, -40)')}`,
  );
  const compileOnce = () => compileWorld(parseWorldSource(src, 'multi.ashfox'));
  const prod = compileOnce();
  assert.deepEqual(
    prod.boulevards.map((b) => b.name),
    ['main_ave', 'reversed_ave'],
  );
  assert.equal(
    JSON.stringify(prod.boulevards),
    JSON.stringify(compileOnce().boulevards),
    'multi-boulevard compile must be deterministic',
  );
  const medHalf = 1.5;
  const hf = prod.heightfield;
  assert.equal(sampleSurfaceAt(hf, -10, -80), URBAN_ROAD_SURFACE_CODES.medianPlanted);
  assert.equal(sampleSurfaceAt(hf, 70, 0), URBAN_ROAD_SURFACE_CODES.medianPlanted);
  assert.equal(
    sampleSurfaceAt(hf, -10, -80 + medHalf + 3.25),
    URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  );
  assert.equal(
    sampleSurfaceAt(hf, 70 - (medHalf + 3.25), 0),
    URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  );
  for (const sec of prod.boulevards) assertNoSlotOverlaps(sec, 9.0);
};

const testCbdShowcaseWorld = (): void => {
  const filePath = path.join(REPO_ROOT, 'showcase', 'assets', 'worlds', 'cbd_boulevard.ashfox');
  const unit = parseWorldSource(fs.readFileSync(filePath, 'utf8'), filePath);
  const previewNames = unit.previews.map((p) => p.name);
  assert.ok(previewNames.includes('boulevard_day_axis'), 'missing boulevard_day_axis preview');
  assert.ok(previewNames.includes('sidewalk_eye'), 'missing sidewalk_eye preview');
  const prod = compileWorld(unit, { structures: new Map(), file: filePath });
  assert.equal(prod.boulevards.length, 1);
  const sec = prod.boulevards[0]!;
  assert.ok(sec.length >= 640, `expected >= 640m boulevard, got ${sec.length}`);
  assert.equal(sec.laneCount, 8);
  assertNoSlotOverlaps(sec, 9.0);
  const signals520 = sec.furnitureSlots.filter(
    (s) => s.kind === 'signal' && Math.abs(s.station - 520) < 12,
  );
  const bollards520 = sec.furnitureSlots.filter(
    (s) => s.kind === 'bollard' && Math.abs(s.station - 520) < 12,
  );
  assert.equal(signals520.length, 2, 'expected both left and right signal slots at showcase 520');
  assert.equal(bollards520.length, 2, 'expected both left and right bollard slots at showcase 520');
  assert.ok(
    signals520.some((s) => s.side === 'left') && signals520.some((s) => s.side === 'right'),
    'expected left and right signal slots at showcase 520',
  );
  assert.ok(
    bollards520.some((s) => s.side === 'left') && bollards520.some((s) => s.side === 'right'),
    'expected left and right bollard slots at showcase 520',
  );
  let maxSurface = 0;
  for (let i = 0; i < prod.heightfield.roadSurface.length; i += 1) {
    const code = prod.heightfield.roadSurface[i]!;
    if (code > maxSurface) maxSurface = code;
  }
  assert.ok(
    maxSurface <= URBAN_ROAD_SURFACE_CODES.medianPlanted,
    `unexpected surface code ${maxSurface}`,
  );
};

const testCrossing58BothSidesAndAnchorMatch = (): void => {
  const src = makeWorldSource(`
    from = (0, -60);
    to = (0, 60);
    lanes = 6;
    lane_width = 3.25;
    median = planted;
    median_width = 3.0;
    sidewalk_width = 5.0;
    crossings = [58];
  `);
  const prod = compileWorld(parseWorldSource(src, 'crossing58.ashfox'));
  const sec = prod.boulevards[0]!;
  assert.equal(sec.crossings.length, 1);
  const signals = sec.furnitureSlots.filter((s) => s.kind === 'signal');
  const pedSignals = sec.furnitureSlots.filter((s) => s.kind === 'ped_signal');
  const bollards = sec.furnitureSlots.filter((s) => s.kind === 'bollard');
  assert.equal(signals.length, 2, 'expected both left and right signal slots at crossings=[58]');
  assert.equal(
    pedSignals.length,
    2,
    'expected both left and right ped_signal slots at crossings=[58]',
  );
  assert.equal(bollards.length, 2, 'expected both left and right bollard slots at crossings=[58]');
  assert.ok(
    bollards.some((s) => s.side === 'left') && bollards.some((s) => s.side === 'right'),
    'expected left and right bollard slots at crossings=[58]',
  );
  const leftSig = signals.find((s) => s.side === 'left')!;
  const rightSig = signals.find((s) => s.side === 'right')!;
  assert.deepEqual(leftSig.position, sec.crossings[0]!.signalAnchors[0]);
  assert.deepEqual(rightSig.position, sec.crossings[0]!.signalAnchors[1]);
};

const testBoulevardGradingExclusionsAndEndCapBlend = (): void => {
  const gridSize = 128;
  const size = 128;
  const cellSize = 1;
  const total = gridSize * gridSize;
  const heights = new Float32Array(total).fill(24);
  const env: VillageTerrainEnv = {
    heights,
    baseHeights: Float32Array.from(heights),
    riverMask: new Float32Array(total),
    waterLevel: new Float32Array(total).fill(-10),
    floodFloor: new Float32Array(total).fill(-10),
    lockedPads: new Uint8Array(total),
    roadMask: new Float32Array(total),
    roadSurface: new Uint8Array(total),
    gridSize,
    size,
    cellSize,
    seaLevel: 0,
  };
  const buildingsMask = new Uint8Array(total);
  const sec = planBoulevard(
    {
      name: 'grade_guard',
      from: [0, -20],
      to: [0, 20],
      lanes: 6,
      laneWidth: 3.25,
      median: 'planted',
      medianWidth: 2.0,
      sidewalkWidth: 4.0,
      treePitch: 10.0,
      crossings: [20],
      frontageSetback: 1.0,
      span: {
        start: { line: 1, column: 1, offset: 0 },
        end: { line: 1, column: 1, offset: 0 },
      },
    },
    env,
    501,
  );
  // Shift original terrain away from planned roadY (~24) so grading mutations are unmistakable.
  env.heights.fill(30);
  const wetIdx = gridCellIndex(env, 3, -5);
  const bldgIdx = gridCellIndex(env, 3, 0);
  const lockedIdx = gridCellIndex(env, 3, 5);
  env.riverMask[wetIdx] = 0.8;
  env.heights[wetIdx] = 19;
  buildingsMask[bldgIdx] = 1;
  env.heights[bldgIdx] = 31;
  env.lockedPads[lockedIdx] = 1;
  env.heights[lockedIdx] = 32;

  stampBoulevardPaving(sec, env, buildingsMask);

  assert.equal(env.heights[wetIdx], 19, 'wet cell height must not be mutated');
  assert.equal(env.lockedPads[wetIdx], 0, 'wet cell must not be locked');
  assert.equal(env.roadMask[wetIdx], 0, 'wet cell must not be paved');
  assert.equal(env.heights[bldgIdx], 31, 'building footprint height must not be mutated');
  assert.equal(env.lockedPads[bldgIdx], 0, 'building footprint must not be locked');
  assert.equal(env.roadMask[bldgIdx], 0, 'building footprint must not be paved');
  assert.equal(env.heights[lockedIdx], 32, 'existing locked pad height must not be mutated');
  assert.equal(env.roadMask[lockedIdx], 0, 'existing locked pad must not be paved');

  // Longitudinal end-cap blend at both ends (from z=-20 to z=20): smoothly interpolates
  // from roadY (~24) back to original terrain (30) across the 2m end cap without snapping.
  const startMidY = env.heights[gridCellIndex(env, 0, -21)]!;
  const startOuterY = env.heights[gridCellIndex(env, 0, -22)]!;
  const startBeyondY = env.heights[gridCellIndex(env, 0, -23)]!;
  const endMidY = env.heights[gridCellIndex(env, 0, 21)]!;
  const endOuterY = env.heights[gridCellIndex(env, 0, 22)]!;
  const endBeyondY = env.heights[gridCellIndex(env, 0, 23)]!;
  assert.ok(
    startMidY > 24.5 && startMidY < startOuterY && startOuterY <= 30,
    `expected smooth start cap, got ${startMidY} -> ${startOuterY}`,
  );
  assert.equal(startBeyondY, 30, 'terrain beyond -2m start cap must remain original');
  assert.ok(
    endMidY > 24.5 && endMidY < endOuterY && endOuterY <= 30,
    `expected smooth end cap, got ${endMidY} -> ${endOuterY}`,
  );
  assert.equal(endBeyondY, 30, 'terrain beyond length+2m end cap must remain original');
};

testGrammarValidation();
testPlannerDeterminismAndSlopes();
testCrossSectionStampingVariants();
testMultipleBoulevardsAcrossAxes();
testCbdShowcaseWorld();
testCrossing58BothSidesAndAnchorMatch();
testBoulevardGradingExclusionsAndEndCapBlend();
console.log('world boulevard tests ok');
