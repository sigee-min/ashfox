import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { parseStructureSource } from '../../src/index';
import { compileDrapery, resolveDraperyTiles } from '../../src/compiler/structure/interior/drapery';
const DRAPERY_TILES = resolveDraperyTiles(testStructureCatalog, 'rustic');
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { expandDraperyForRoom } from '../../src/compiler/structure/interior/lowerProps';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import {
  applyFrame,
  applyLinear,
  type FrameTransform,
} from '../../src/compiler/structure/weather/weathering';
import type { Vec3 } from '../../src/model/identity';
import { StructureInputError } from '../../src/project/structure/contract';
import type { InteriorDraperyAst } from '../../src/project/structure/interiorDef';
import type {
  InteriorDraperyKind,
  InteriorDraperySpec,
  InteriorOpeningSpan,
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { solveRoom, solidBoxFlags } from '../support/interior';
const routingRoom: StructureRoomMeta = {
  name: 'routing',
  kind: 'living',
  acousticSpace: 'timber_room',
  from: [0, 0, 0],
  to: [40, 20, 40],
  enclosed: true,
};
const placedDrapery = (
  spec: InteriorDraperyAst,
  frame: FrameTransform,
  room: StructureRoomMeta = routingRoom,
) => {
  const op = transformInteriorOpByFrame(
    testStructureCatalog,
    {
      op: 'interior',
      room: room.name,
      volumes: [],
      groups: [],
      props: [],
      draperies: [spec],
      stories: [],
    },
    frame,
    room,
  );
  return op.draperies.flatMap((d) =>
    expandDraperyForRoom(d, room, []).flatMap((spec) => compileDrapery(spec, DRAPERY_TILES)),
  );
};

const placeRoom = (room: StructureRoomMeta, frame: FrameTransform): StructureRoomMeta => {
  const a = applyFrame(room.from, frame);
  const b = applyFrame(room.to, frame);
  return {
    ...room,
    from: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
};

const placePoint16 = (point: Vec3, frame: FrameTransform): Vec3 => {
  const [x, y, z] = applyLinear(point, frame);
  return [x + 16 * frame.offset[0], y + 16 * frame.offset[1], z + 16 * frame.offset[2]];
};

const placeCellPoint16 = (point: Vec3, frame: FrameTransform): Vec3 => {
  const [x, y, z] = applyLinear([point[0] - 8, point[1] - 8, point[2] - 8], frame);
  return [x + 16 * frame.offset[0] + 8, y + 16 * frame.offset[1] + 8, z + 16 * frame.offset[2] + 8];
};

const placeBoxBy = (
  box: SubVoxelBoxIR,
  frame: FrameTransform,
  placePt: (point: Vec3, frame: FrameTransform) => Vec3,
): SubVoxelBoxIR => {
  const a = placePt(box.from_16, frame);
  const b = placePt(box.to_16, frame);
  return {
    ...box,
    from_16: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    to_16: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
};

const placeBox16 = (box: SubVoxelBoxIR, frame: FrameTransform): SubVoxelBoxIR =>
  placeBoxBy(box, frame, placePoint16);

const placeCellBox16 = (box: SubVoxelBoxIR, frame: FrameTransform): SubVoxelBoxIR =>
  placeBoxBy(box, frame, placeCellPoint16);

const roundBox = (box: SubVoxelBoxIR) => ({
  ...box,
  from_16: box.from_16.map((v) => Math.round(v * 1e8) / 1e8),
  to_16: box.to_16.map((v) => Math.round(v * 1e8) / 1e8),
});

const xPipe: InteriorDraperySpec = {
  id: 'route',
  kind: 'pipes',
  on_target: 'ceiling_span',
  from_16: [32, 64, 48],
  to_16: [96, 80, 48],
  sag_16: 4,
};

const assertCompanionOffset = (spec: InteriorDraperySpec, dx: number, dz: number): void => {
  const cable = compileDrapery({ ...spec, kind: 'cables' }, DRAPERY_TILES);
  const count = cable.length / 2;
  assert.ok(Number.isInteger(count) && count > 1);
  for (let i = 0; i < count; i += 1) {
    const [main, sub] = [cable[i]!, cable[i + count]!];
    assert.equal(main.id, `${spec.id}:main_${i}`);
    assert.equal(sub.id, `${spec.id}:sub_${i}`);
    const centerDelta = (axis: 0 | 2) =>
      (sub.from_16[axis] + sub.to_16[axis] - main.from_16[axis] - main.to_16[axis]) / 2;
    assert.ok(Math.abs(centerDelta(0) - dx) < 1e-8);
    assert.ok(Math.abs(centerDelta(2) - dz) < 1e-8);
  }
};

const testRoutingTopology = (): void => {
  const pipe = compileDrapery(xPipe, DRAPERY_TILES);
  assert.deepEqual(
    pipe.map((b) => [b.id, b.from_16, b.to_16]),
    [
      ['route:run_a', [31, 63, 47], [65, 65, 49]],
      ['route:elbow', [62.7, 62.7, 46.7], [65.3, 81.3, 49.3]],
      ['route:run_b', [63, 79, 47], [97, 81, 49]],
    ],
  );
  assertCompanionOffset(xPipe, 0, 1);
  assertCompanionOffset({ ...xPipe, to_16: [32, 80, 112] }, -1, 0);
  assertCompanionOffset({ ...xPipe, facing: 'north' }, 0, -1);
};

const assertRoutingFrames = (spec: InteriorDraperySpec): void => {
  const base = compileDrapery(spec, DRAPERY_TILES);
  const horizontalSpan = spec.from_16[0] !== spec.to_16[0] || spec.from_16[2] !== spec.to_16[2];
  for (const rotate of [0, 90, 180, 270] as const) {
    for (const mirrorX of [false, true]) {
      const frame: FrameTransform = { rotate, mirrorX, offset: [12, 3, 18] };
      const expected = base.map((b) => roundBox(placeBox16(b, frame)));
      const message = `${spec.id} ${spec.kind}, rotate ${rotate}, mirror ${mirrorX}`;
      assert.deepEqual(placedDrapery(spec, frame).map(roundBox), expected, message);
      if (!mirrorX && !spec.facing && horizontalSpan) {
        const direct = compileDrapery(
          {
            ...spec,
            from_16: placePoint16(spec.from_16, frame),
            to_16: placePoint16(spec.to_16, frame),
          },
          DRAPERY_TILES,
        );
        assert.deepEqual(direct.map(roundBox), expected, `direct ${message}`);
      }
    }
  }
};

const testRoutingFrames = (): void => {
  const variants: readonly InteriorDraperySpec[] = [
    xPipe,
    { ...xPipe, id: 'z', to_16: [32, 80, 112] },
    { ...xPipe, id: 'reverse', from_16: xPipe.to_16, to_16: xPipe.from_16 },
    { ...xPipe, id: 'diagonal', to_16: [96, 80, 112] },
    { ...xPipe, id: 'vertical', to_16: [32, 80, 48] },
    { ...xPipe, id: 'explicit', to_16: [96, 80, 72], facing: 'north' },
  ];
  for (const spec of variants) {
    assertRoutingFrames(spec);
    assertRoutingFrames({ ...spec, kind: 'cables' });
  }
};

const implicitRoom: StructureRoomMeta = {
  ...routingRoom,
  name: 'implicit_routing',
  from: [2, 0, 1],
  to: [12, 8, 7],
};

const testImplicitCeilingSpanFrames = (): void => {
  const variants: readonly InteriorDraperyAst[] = [
    { id: 'imp_pipe', kind: 'pipes', on_target: 'ceiling_span' },
    { id: 'imp_pipe_south', kind: 'pipes', on_target: 'ceiling_span', facing: 'south' },
    { id: 'imp_pipe_north', kind: 'pipes', on_target: 'ceiling_span', facing: 'north' },
    { id: 'imp_cable', kind: 'cables', on_target: 'ceiling_span' },
    { id: 'imp_cable_south', kind: 'cables', on_target: 'ceiling_span', facing: 'south' },
    { id: 'imp_cable_sag', kind: 'cables', on_target: 'ceiling_span', sag_16: 2 },
  ];
  for (const ast of variants) {
    const base = expandDraperyForRoom(ast, implicitRoom, []).flatMap((spec) =>
      compileDrapery(spec, DRAPERY_TILES),
    );
    for (const rotate of [0, 90, 180, 270] as const) {
      for (const mirrorX of [false, true]) {
        const frame: FrameTransform = { rotate, mirrorX, offset: [12, 3, 18] };
        const room = placeRoom(implicitRoom, frame);
        const expected = base.map((b) => roundBox(placeCellBox16(b, frame)));
        const actual = placedDrapery(ast, frame, room).map(roundBox);
        assert.deepEqual(actual, expected, `${ast.id}, rotate ${rotate}, mirror ${mirrorX}`);
        for (const box of actual) {
          assert.ok(box.from_16[0] > room.from[0] * 16 && box.to_16[0] < (room.to[0] + 1) * 16);
          assert.ok(box.from_16[2] > room.from[2] * 16 && box.to_16[2] < (room.to[2] + 1) * 16);
        }
      }
    }
  }
};

const draperySource = (body: string): string => `ashfox 1
structure pleat_test {
  size = (9b, 6b, 9b);
  floor f {
    at = 0b;
    height = 5b;
    room r {
      from = (0b, 0b);
      size = (9b, 9b);
      kind = living;
      interior {
        ${body}
      }
    }
  }
}`;

const panelBoxes = (boxes: readonly SubVoxelBoxIR[]): readonly SubVoxelBoxIR[] =>
  boxes.filter((b) => /:p\d+_/.test(b.id));

const testCurtainPleatGeometry = (): void => {
  const baseSpec: InteriorDraperySpec = {
    id: 'win_curtain',
    kind: 'curtains',
    on_target: 'windows',
    from_16: [16, 64, 16],
    to_16: [48, 32, 16],
    facing: 'north',
    sag_16: 4,
    tieback: true,
    split_panels: 2,
  };
  const omitBoxes = compileDrapery(baseSpec, DRAPERY_TILES);
  assert.deepEqual(omitBoxes, compileDrapery({ ...baseSpec, pleats: 1 }, DRAPERY_TILES));

  const counts = [1, 2, 4, 8, 64] as const;
  const compiled = counts.map((pleats) => compileDrapery({ ...baseSpec, pleats }, DRAPERY_TILES));
  for (let i = 0; i < counts.length; i += 1) {
    const pleats = counts[i]!;
    const fabric = panelBoxes(compiled[i]!);
    assert.equal(fabric.length, 2 * 4 * pleats, `expected ${2 * 4 * pleats} fabric boxes`);
    for (const box of fabric) {
      assert.ok(box.to_16[0] > box.from_16[0], 'pleat box width must be positive');
      assert.ok(box.to_16[1] > box.from_16[1], 'pleat box height must be positive');
      assert.ok(box.to_16[2] > box.from_16[2], 'pleat box depth must be positive');
    }
  }
  for (let i = 1; i < compiled.length; i += 1) {
    assert.notDeepEqual(compiled[i - 1], compiled[i], 'distinct pleat counts must alter geometry');
  }
  const p4Fabric = panelBoxes(compiled[2]!);
  const c0 = p4Fabric.find((b) => b.id === 'win_curtain:p0_0_0')!;
  const c1 = p4Fabric.find((b) => b.id === 'win_curtain:p0_0_1')!;
  assert.notEqual(c0.from_16[2], c1.from_16[2], 'adjacent pleats must alternate normal offset');
};

const parseSingleDrapery = (body: string, file: string): InteriorDraperyAst => {
  const parsed = parseStructureSource(draperySource(body), file);
  const floor = parsed.ops.find((o) => o.op === 'floor');
  assert.ok(floor && floor.op === 'floor', 'expected floor op');
  const room = floor.ops.find((o) => o.op === 'room');
  assert.ok(room && room.op === 'room' && room.interior, 'expected room interior op');
  assert.equal(room.interior.draperies.length, 1);
  return room.interior.draperies[0]!;
};

const testAuthoredCurtainPleats = (): void => {
  const winOpening: InteriorOpeningSpan = {
    id: 'w0',
    kind: 'window',
    wall: 'north',
    from: [2, 1, 0],
    to: [4, 3, 0],
  };
  const d2 = parseSingleDrapery('drapery curtains { on = windows; pleats = 2; }', 'pleats2.ashfox');
  const d6 = parseSingleDrapery('drapery curtains { on = windows; pleats = 6; }', 'pleats6.ashfox');
  assert.equal(d2.pleats, 2);
  assert.equal(d6.pleats, 6);
  const geo2 = expandDraperyForRoom(d2, implicitRoom, [winOpening]).flatMap((spec) =>
    compileDrapery(spec, DRAPERY_TILES),
  );
  const geo6 = expandDraperyForRoom(d6, implicitRoom, [winOpening]).flatMap((spec) =>
    compileDrapery(spec, DRAPERY_TILES),
  );
  assert.notDeepEqual(geo2, geo6, 'authored curtain pleats must change opening geometry');

  const exp2 = parseSingleDrapery(
    'drapery curtains { from = (16, 64, 16); to = (48, 32, 16); pleats = 3; }',
    'exp3.ashfox',
  );
  const exp5 = parseSingleDrapery(
    'drapery curtains { from = (16, 64, 16); to = (48, 32, 16); pleats = 5; }',
    'exp5.ashfox',
  );
  const expGeo2 = expandDraperyForRoom(exp2, implicitRoom, []).flatMap((spec) =>
    compileDrapery(spec, DRAPERY_TILES),
  );
  const expGeo5 = expandDraperyForRoom(exp5, implicitRoom, []).flatMap((spec) =>
    compileDrapery(spec, DRAPERY_TILES),
  );
  assert.notDeepEqual(expGeo2, expGeo5, 'authored curtain pleats must change explicit geometry');
};

const testUnsupportedPleatDiagnostics = (): void => {
  const winOpening: InteriorOpeningSpan = {
    id: 'w0',
    kind: 'window',
    wall: 'north',
    from: [2, 1, 0],
    to: [4, 3, 0],
  };
  const unsupportedKinds: readonly InteriorDraperyKind[] = [
    'noren',
    'trailing_vine',
    'tapestry',
    'banner',
    'chains',
    'cables',
    'pipes',
  ];
  for (const kind of unsupportedKinds) {
    assert.throws(
      () =>
        parseStructureSource(
          draperySource(`drapery ${kind} { pleats = 4; }`),
          `bad_${kind}.ashfox`,
        ),
      (err: unknown) => {
        assert.ok(err instanceof StructureInputError);
        assert.equal(err.detail.file, `bad_${kind}.ashfox`);
        assert.ok(err.detail.span && err.detail.span.start.line >= 1);
        assert.match(err.message, /pleats/);
        return true;
      },
      `drapery ${kind} with pleats must emit source-owned diagnostic`,
    );
    const lowered = expandDraperyForRoom(
      { id: `d_${kind}`, kind, on_target: 'windows', pleats: 4 },
      implicitRoom,
      [winOpening],
    );
    for (const spec of lowered) {
      assert.equal(spec.pleats, undefined, `lowerProps must not propagate pleats to ${kind}`);
    }
  }
  for (const badPleats of [0, 65]) {
    assert.throws(
      () =>
        parseStructureSource(
          draperySource(`drapery curtains { pleats = ${badPleats}; }`),
          `range_${badPleats}.ashfox`,
        ),
      (err: unknown) =>
        err instanceof StructureInputError && /pleats within 1\.\.64/.test(err.message),
      `pleats = ${badPleats} must be rejected`,
    );
  }
};

const assertSubdivision = (kind: 'curtains' | 'noren', width: number, count: number): void => {
  const axis = count % 2 === 0 ? 0 : 2;
  const start = [16, 64, 16];
  const end = [16, 32, 16];
  start[axis] = 16 + width;
  const extras = kind === 'curtains' ? 'pleats = 4; tieback = true;' : '';
  const d = parseSingleDrapery(
    `drapery ${kind} { from = (${start}); to = (${end}); split_panels = ${count}; ${extras} }`,
    'panels.ashfox',
  );
  const [spec] = expandDraperyForRoom(d, implicitRoom, []);
  assert.ok(spec);
  const boxes = compileDrapery(spec, DRAPERY_TILES);
  assert.deepEqual(boxes, compileDrapery(spec, DRAPERY_TILES));
  const fabric =
    kind === 'curtains' ? panelBoxes(boxes) : boxes.filter((b) => b.id.includes(':slit_'));
  const boxesPerPanel = kind === 'curtains' ? 16 : 1;
  assert.equal(fabric.length, count * boxesPerPanel);
  let previousEnd = 16;
  for (let p = 0; p < count; p += 1) {
    const panel = fabric.slice(p * boxesPerPanel, (p + 1) * boxesPerPanel);
    const min = Math.min(...panel.map((b) => b.from_16[axis]));
    const max = Math.max(...panel.map((b) => b.to_16[axis]));
    assert.ok(min >= previousEnd && max > min && max <= 16 + width);
    if (p === 0) assert.equal(min, 16);
    if (p === count - 1 && (count > 1 || kind === 'noren')) assert.equal(max, 16 + width);
    previousEnd = max;
  }
  const clothSet = new Set(fabric);
  const hardware = boxes.filter((b) => !clothSet.has(b));
  assert.equal(hardware.length, kind === 'curtains' ? 3 + count * 3 : 1);
  assert.equal(
    new Set(hardware.map((b) => JSON.stringify([b.from_16, b.to_16]))).size,
    hardware.length,
  );
  for (const b of boxes) {
    assert.ok(
      b.from_16.every(
        (v, i) => Number.isFinite(v) && Number.isFinite(b.to_16[i]) && v < b.to_16[i],
      ),
    );
    if (clothSet.has(b) || b.id.includes(':ring_') || b.id.includes(':tie_')) {
      assert.ok(b.from_16[axis] >= 16 && b.to_16[axis] <= 16 + width);
    }
  }
};

const testImpossiblePanelSpans = (): void => {
  for (const kind of ['curtains', 'noren'] as const) {
    const d = parseSingleDrapery(
      `drapery ${kind} { from = (16, 64, 16); to = (16, 32, 16); split_panels = 4; }`,
      'zero_span.ashfox',
    );
    const [spec] = expandDraperyForRoom(d, implicitRoom, []);
    assert.ok(spec);
    assert.throws(
      () => compileDrapery(spec, DRAPERY_TILES),
      /split_panels cannot fit positive widths/,
    );
    assert.throws(
      () => compileDrapery({ ...spec, to_16: [16 + Number.EPSILON * 16, 32, 16] }, DRAPERY_TILES),
      /split_panels cannot fit positive widths/,
    );
  }
};

const testRoomPleatedCurtainAccumulation = (): void => {
  const curtainCount = 20;
  const splitPanels = 32;
  const pleats = 64;
  const draperies: InteriorDraperySpec[] = Array.from({ length: curtainCount }, (_, i) => ({
    id: `c_${i}`,
    kind: 'curtains',
    on_target: 'windows',
    from_16: [16, 64, 16],
    to_16: [48, 32, 16],
    facing: 'north',
    sag_16: 4,
    split_panels: splitPanels,
    pleats,
  }));
  const room: InteriorRoomInput = {
    room_id: 'pleated_hall',
    kind: 'living',
    style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0.5 },
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'none',
      wainscot: 'none',
      molding: 'none',
      ceiling: 'flat',
    },
    bounds_from: [0, 0, 0],
    bounds_to: [9, 5, 9],
    openings: [
      { id: 'd0', kind: 'door', wall: 'south', from: [4, 1, 9], to: [4, 2, 9] },
      { id: 'w0', kind: 'window', wall: 'north', from: [2, 2, 0], to: [4, 3, 0] },
    ],
    volumes: [],
    props: [],
    stories: [],
    draperies,
    seed: 1,
  };
  const shellMarker: SubVoxelBoxIR = {
    id: 'shell_marker',
    from_16: [0, 0, 0],
    to_16: [16, 16, 16],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
  const solved = solveRoom(room, [shellMarker]);
  const boxesPerCurtain = 3 + splitPanels * (2 + 4 * pleats);
  const expectedDraperyCount = curtainCount * boxesPerCurtain;
  const draperyBoxes = solved.boxes.filter((b) => b.semantic_tag === 'drapery:curtains');
  assert.equal(draperyBoxes.length, expectedDraperyCount);
  assert.equal(draperyBoxes[0]!.id, 'c_0:rod');
  assert.equal(draperyBoxes[boxesPerCurtain - 1]!.id, 'c_0:p31_3_63');
  assert.equal(draperyBoxes[boxesPerCurtain]!.id, 'c_1:rod');
  assert.equal(draperyBoxes[expectedDraperyCount - 1]!.id, `c_${curtainCount - 1}:p31_3_63`);
  assert.equal(solved.boxes[0]!.id, 'shell_marker');
  assert.ok(solved.window_panes.length > 0, 'expected glazing pane after drapery boxes');
  assert.equal(
    solved.boxes[solved.boxes.length - 1]!.id,
    solved.window_panes[solved.window_panes.length - 1]!.box.id,
  );
};

testRoutingTopology();
testRoutingFrames();
testImplicitCeilingSpanFrames();
testCurtainPleatGeometry();
testAuthoredCurtainPleats();
testUnsupportedPleatDiagnostics();
for (const kind of ['curtains', 'noren'] as const) {
  for (const width of [32, 16, 2]) {
    for (let count = 1; count <= 32; count += 1) assertSubdivision(kind, width, count);
  }
}
testImpossiblePanelSpans();
testRoomPleatedCurtainAccumulation();
console.log('ashfox drapery routing frame tests ok');
