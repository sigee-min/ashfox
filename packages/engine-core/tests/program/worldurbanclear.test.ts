import { testTable } from '../support/atlas';
import assert from 'node:assert/strict';
import type { WorldCompiledLane, WorldVillageProp } from '../../src/compiler/world/contract';
import type { PlacementBox } from '../../src/compiler/world/footprint';
import {
  gridCellIndex,
  type PlannedPlacementEntry,
} from '../../src/compiler/world/village/contract';
import {
  dressModernUrban,
  mountUtilityWireSpan,
  registerWireSites,
} from '../../src/compiler/world/village/modernDress';
import { propSpecOf } from '../../src/compiler/world/village/propCatalog';
import { placeProp, tryMountProp } from '../../src/compiler/world/village/propSite';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  collectStandingProps,
  isInstancedWorldProp,
  resolvePropBundle,
} from '../../src/export/targets/gltf/world/worldScatterBatch';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { testPropModels } from '../support/propbundle';
import { makeCtx, SIZE, GRID_SIZE, GROUND_Y, CELL_SIZE } from '../support/dressing';
import { reseatVillageProps } from '../../src/compiler/world/village/dressing';
const makeBuildingEntry = (
  alias: string,
  x: number,
  z: number,
  w: number,
  d: number,
  heightM: number,
): PlannedPlacementEntry => ({
  placement: {
    alias,
    settlement: 'test_urban',
    structure: 'box_bldg',
    role: 'shop',
    position: [x, GROUND_Y, z],
    facingDeg: 0,
    footprint: [w, d],
    padElevation: GROUND_Y,
    maxClearanceDelta: 0,
  },
  doorThreshold: [x, z + d * 0.5 + 1],
  structureRef: {
    id: 'box_bldg',
    size: [w, heightM, d],
    doorThresholds: [],
  },
  span: {
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
  },
});
const customSpans = (wire: WorldVillageProp) => {
  const custom = registerWireSites(
    { ...wire, id: 'crossing', asset: 'copper_line', kind: 'cable', position: [0, GROUND_Y, 8] },
    [
      [-4, 8],
      [4, 8],
    ],
  );
  const flat = registerWireSites(
    { ...custom, id: 'level', asset: 'fiber_line', position: [-8, GROUND_Y, 8] },
    [
      [-12, 8],
      [-4, 8],
    ],
  );
  return { custom, flat };
};

const wireSettlement = () => {
  const ctx = makeCtx({
    lanes: [
      {
        id: 'cross',
        rank: 'alley',
        width: 3,
        points: [
          [-10, 20, 0],
          [10, 20, 0],
        ],
      },
    ],
  });
  dressModernUrban(ctx, []);
  const wires = ctx.props.filter((p) => p.asset === 'utility_wire');
  assert.ok(wires.length >= 2);
  const { custom, flat } = customSpans(wires[0]!);
  ctx.tally.set('cable', { requested: 3, placed: 2 });
  const placementReport = {
    ...ctx.village.placement,
    authoredRadius: 28,
    props: Object.fromEntries(ctx.tally),
  };
  const settlement = {
    ...ctx.village,
    padElevation: GROUND_Y,
    placements: [],
    village: {
      ...ctx.village,
      lanes: ctx.lanes,
      plinths: [],
      props: [...ctx.props, custom, flat],
      exclusionMasks: [],
      placementReport,
    },
  };
  return { settlement, wires, custom, flat, env: ctx.env };
};

const checkFinalWires = (): void => {
  const { settlement, wires, custom, flat, env } = wireSettlement();
  for (const step of [0, 1, -1, 2]) {
    const heights = Float32Array.from(
      env.heights,
      (_, i) => GROUND_Y + (i % GRID_SIZE > GRID_SIZE / 2 ? step : 0),
    );
    const result = reseatVillageProps([settlement], heights, GRID_SIZE, SIZE, 32)[0]!.village!;
    const poles = result.props.filter((p) => p.asset === 'utility_pole');
    const spans = result.props.filter((p) => p.asset === 'utility_wire');
    assert.equal(spans.length, wires.length - Number(step === 2));
    assert.equal(result.placementReport!.props.utility_wire!.placed, spans.length);
    const crossing = result.props.find((p) => p.id === custom.id);
    if (step === 2) assert.equal(crossing, undefined);
    else {
      assert.ok(crossing);
      assert.equal(crossing.position[1], GROUND_Y + step / 2);
      assert.equal(crossing.riseY ?? 0, step);
    }
    const level = result.props.find((p) => p.id === flat.id);
    assert.deepEqual(level, flat);
    assert.deepEqual(result.placementReport!.props.cable, {
      requested: 3,
      placed: step === 2 ? 1 : 2,
    });
    if (step === 0) assert.deepEqual(spans, wires);
    for (const [i, w] of wires.entries()) {
      const a = poles[i]!.position[1];
      const b = poles[i + 1]!.position[1];
      const span = spans.find((p) => p.id === w.id);
      if (Math.abs(b - a) > 1) assert.equal(span, undefined);
      else {
        assert.ok(span);
        assert.equal(span.position[1] - (span.riseY ?? 0) / 2, a);
        assert.equal(span.position[1] + (span.riseY ?? 0) / 2, b);
      }
    }
  }
};
checkFinalWires();

const run = (): void => {
  // 1. Between-sample narrow crosswalk cell inside a wide ground prop footprint is rejected.
  {
    const ctx = makeCtx();
    // bus_shelter footprint is 2.9m x 1.3m; (0.7, 0.25) is strictly inside, avoiding center, corners, and edge midpoints.
    const cwIdx = gridCellIndex(ctx.env, 0.7, 0.25);
    ctx.env.roadSurface[cwIdx] = URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
    const rejected = placeProp(ctx, { id: 'shelter_cw', asset: 'bus_shelter' }, [
      { at: [0, 0], facingDeg: 0 },
    ]);
    assert.equal(rejected, null, 'bus_shelter must reject between-sample interior crosswalk cell');

    ctx.env.roadSurface[cwIdx] = URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
    const accepted = placeProp(ctx, { id: 'shelter_ok', asset: 'bus_shelter' }, [
      { at: [0, 0], facingDeg: 0 },
    ]);
    assert.ok(accepted !== null, 'bus_shelter accepts once crosswalk cell is cleared');
  }

  // 2. Angled narrow lane slicing across a ground prop footprint between samples is rejected.
  {
    // bus_shelter at (0,0) spans x in [-1.45, 1.45], z in [-0.65, 0.65].
    // Lane segment from (0.6, -2.5) to (1.1, 2.5) with width 0.4 slices cleanly between center (0,0) and corners/midpoints.
    const angledLane: WorldCompiledLane = {
      id: 'angled_alley',
      rank: 'alley',
      width: 0.4,
      points: [
        [0.6, GROUND_Y, -2.5],
        [1.1, GROUND_Y, 2.5],
      ],
    };
    const ctx = makeCtx({ lanes: [angledLane] });
    const rejected = placeProp(ctx, { id: 'shelter_lane', asset: 'bus_shelter' }, [
      { at: [0, 0], facingDeg: 0 },
    ]);
    assert.equal(
      rejected,
      null,
      'bus_shelter must reject angled lane intersecting between samples',
    );
  }

  // 3. Hanging prop footprint checked against protected crosswalk cells & street lanes (not just anchor point).
  {
    const ctx = makeCtx();
    // shop_awning at (0, 0) spans x in [-1.15, 1.15], z in [-0.55, 0.55].
    // Anchor (0, 0) is clean sidewalk, but cell at (0.95, 0.35) is crosswalk.
    const cwIdx = gridCellIndex(ctx.env, 0.95, 0.35);
    ctx.env.roadSurface[cwIdx] = URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
    const rejectedCw = tryMountProp(
      ctx,
      { id: 'awning_cw', asset: 'shop_awning', levelY: GROUND_Y },
      { at: [0, 0], facingDeg: 0 },
    );
    assert.equal(
      rejectedCw,
      false,
      'hanging shop_awning must reject crosswalk intersecting outer footprint',
    );
  }

  // 4. Height-aware doorway clearance: high awning clears doorway, low-mounted awning is rejected.
  {
    const doorBox: PlacementBox = {
      position: [0, 0, 0],
      facingDeg: 0,
      footprint: [1.3, 2.5],
    };
    const ctx = makeCtx({ keepClear: [doorBox] });
    // shop_awning mountHeightM is [2.76, 3.36]. At levelY = GROUND_Y - 1, minY = GROUND_Y + 1.76 < GROUND_Y + 2.4 -> rejected.
    const rejectedLow = tryMountProp(
      ctx,
      { id: 'awning_low', asset: 'shop_awning', levelY: GROUND_Y - 1 },
      { at: [0, 0], facingDeg: 0 },
    );
    assert.equal(rejectedLow, false, 'hanging prop encroaching below doorway headroom is rejected');

    // At levelY = GROUND_Y, minY = GROUND_Y + 2.76 >= GROUND_Y + 2.4 -> accepted.
    const acceptedHigh = tryMountProp(
      ctx,
      { id: 'awning_high', asset: 'shop_awning', levelY: GROUND_Y },
      { at: [0, 0], facingDeg: 0 },
    );
    assert.equal(acceptedHigh, true, 'hanging prop clearing doorway headroom is accepted');
  }

  // 5. Height-aware masonry clearance: neighboring building or tall retaining wall rejects; low retaining wall allows.
  {
    const bldg = makeBuildingEntry('neighbor', 0.5, 0, 4, 4, 10);
    const ctxBldg = makeCtx({ village: { entries: [bldg] } });
    // neon_sign_horizontal at (-1.5, 0) spans x in [-2.45, -0.55], overlapping building x in [-1.5, 2.5] at mount height.
    const rejectedWall = tryMountProp(
      ctxBldg,
      { id: 'neon_bldg', asset: 'neon_sign_horizontal', levelY: GROUND_Y },
      { at: [-1.5, 0], facingDeg: 0 },
    );
    assert.equal(
      rejectedWall,
      false,
      'hanging prop overlapping solid building masonry at mount height is rejected',
    );

    const ctxLowWall = makeCtx({
      village: {
        retainingWalls: [
          {
            id: 'low_wall',
            start: [-2, 0],
            end: [2, 0],
            topY: GROUND_Y + 1.5,
            bottomY: GROUND_Y,
            thickness: 0.6,
            style: 'masonry',
          },
        ],
      },
    });
    assert.equal(
      tryMountProp(
        ctxLowWall,
        { id: 'neon_over_low_wall', asset: 'neon_sign_horizontal', levelY: GROUND_Y },
        { at: [0, 0], facingDeg: 0 },
      ),
      true,
      'hanging prop clears retaining wall whose topY is below mountHeightM[0]',
    );

    const ctxTallWall = makeCtx({
      village: {
        retainingWalls: [
          {
            id: 'tall_wall',
            start: [-2, 0],
            end: [2, 0],
            topY: GROUND_Y + 4.0,
            bottomY: GROUND_Y,
            thickness: 0.6,
            style: 'masonry',
          },
        ],
      },
    });
    assert.equal(
      tryMountProp(
        ctxTallWall,
        { id: 'neon_hits_tall_wall', asset: 'neon_sign_horizontal', levelY: GROUND_Y },
        { at: [0, 0], facingDeg: 0 },
      ),
      false,
      'hanging prop rejects retaining wall reaching above mountHeightM[0]',
    );
  }

  // 6. Hard-cut check: utility_pole mesh has zero fixed 3m wire stubs (Z extent <= 0.35m).
  const propModels = testPropModels();
  {
    const poleBundle = resolvePropBundle('utility_pole', propModels);
    assert.ok(poleBundle.solid.indices.length > 0);
    let maxZ = 0;
    for (let i = 2; i < poleBundle.solid.positions.length; i += 3) {
      maxZ = Math.max(maxZ, Math.abs(poleBundle.solid.positions[i]!));
    }
    assert.ok(maxZ <= 0.35, `utility_pole must have no fixed wire stub (maxZ=${maxZ.toFixed(3)})`);
  }

  // 7. Wire spans derived from accepted neighboring poles, including skipped candidate & side-switched pole.
  {
    const alley: WorldCompiledLane = {
      id: 'back_alley_1',
      rank: 'alley',
      width: 3,
      points: [
        [-22, GROUND_Y, 0],
        [22, GROUND_Y, 0],
      ],
    };
    // Sampled candidates along [-22, 22] at step 6.5m fall at x = -18.75, -12.25, -5.75, 0.75, ...
    // Block BOTH sides at x = -12.25 so that pole is skipped (13m span from -18.75 to -5.75),
    // and block side +1 (z > 0) at x = 0.75 so that pole switches to side -1 (z < 0).
    const blockers: PlacementBox[] = [
      { position: [-12.25, 0, 3.0], facingDeg: 0, footprint: [4.0, 5.0] },
      { position: [-12.25, 0, -3.0], facingDeg: 0, footprint: [4.0, 5.0] },
      { position: [0.75, 0, 3.0], facingDeg: 0, footprint: [4.0, 5.0] },
    ];
    const ctx = makeCtx({ lanes: [alley], keepClear: blockers });
    dressModernUrban(ctx, []);

    const poles = ctx.props.filter((p) => p.asset === 'utility_pole');
    const wires = ctx.props.filter((p) => p.asset === 'utility_wire');
    assert.ok(poles.length >= 3, `expected >= 3 poles along alley, got ${poles.length}`);
    assert.equal(wires.length, poles.length - 1, 'exactly N-1 wire spans for N accepted poles');

    const baseHalf = propSpecOf('utility_wire').half[0];
    let hasSkippedSpan = false;
    let hasSideSwitchSpan = false;
    for (let i = 0; i < wires.length; i += 1) {
      const a = poles[i]!;
      const b = poles[i + 1]!;
      const w = wires[i]!;
      const expectedSpan = Math.hypot(b.position[0] - a.position[0], b.position[2] - a.position[2]);
      const actualSpan = baseHalf * 2 * (w.stretchX ?? 1);
      assert.ok(
        Math.abs(actualSpan - expectedSpan) <= 0.05,
        `wire ${i} span ${actualSpan.toFixed(2)}m matches pole distance ${expectedSpan.toFixed(2)}m`,
      );
      if (expectedSpan >= 11) hasSkippedSpan = true;
      if (Math.sign(a.position[2]) !== Math.sign(b.position[2])) hasSideSwitchSpan = true;

      const rad = (w.facingDeg * Math.PI) / 180;
      const [dx, dz] = [Math.cos(rad) * (actualSpan * 0.5), -Math.sin(rad) * (actualSpan * 0.5)];
      const endA = [w.position[0] - dx, w.position[2] - dz] as const;
      const endB = [w.position[0] + dx, w.position[2] + dz] as const;
      assert.ok(
        Math.hypot(endA[0] - a.position[0], endA[1] - a.position[2]) <= 0.05,
        `wire ${i} start attaches to pole ${i}`,
      );
      assert.ok(
        Math.hypot(endB[0] - b.position[0], endB[1] - b.position[2]) <= 0.05,
        `wire ${i} end attaches to pole ${i + 1}`,
      );
    }
    assert.ok(hasSkippedSpan, 'covered a skipped-candidate long span (>= 11m)');
    assert.ok(hasSideSwitchSpan, 'covered a side-switched diagonal cross-alley span');

    // Also verify mountUtilityWireSpan rejects out-of-range spans and steep steps cleanly.
    assert.equal(
      mountUtilityWireSpan(
        ctx,
        { at: [0, 0], y: GROUND_Y },
        { at: [30, 0], y: GROUND_Y },
        'wire_too_long',
      ),
      false,
      'wire span beyond MAX_WIRE_SPAN_M is rejected',
    );
    assert.equal(
      mountUtilityWireSpan(
        ctx,
        { at: [0, 0], y: GROUND_Y },
        { at: [8, 0], y: GROUND_Y + 1.5 },
        'wire_too_steep',
      ),
      false,
      'wire span with elevation delta beyond MAX_WIRE_STEP_Y_M is rejected',
    );
  }

  // 8. Uneven-terrain regression: emitted wire mesh endpoints match BOTH pole insulator mount heights.
  {
    const slopedLane: WorldCompiledLane = {
      id: 'sloped_alley',
      rank: 'alley',
      width: 3,
      points: [
        [-18, GROUND_Y, 0],
        [18, GROUND_Y, 0],
      ],
    };
    const slopedCtx = makeCtx({ lanes: [slopedLane] });
    for (let gz = 0; gz < GRID_SIZE; gz += 1) {
      for (let gx = 0; gx < GRID_SIZE; gx += 1) {
        const h = GROUND_Y + 0.15 * (-SIZE / 2 + gx * CELL_SIZE);
        slopedCtx.env.heights[gz * GRID_SIZE + gx] = slopedCtx.env.baseHeights[
          gz * GRID_SIZE + gx
        ] = h;
      }
    }
    dressModernUrban(slopedCtx, []);

    const poles = slopedCtx.props.filter((p) => p.asset === 'utility_pole');
    const wires = slopedCtx.props.filter((p) => p.asset === 'utility_wire');
    assert.ok(poles.length >= 4 && wires.length === poles.length - 1, 'sloped alley spans poles');

    const { village: placedWires } = collectStandingProps(
      {
        pois: [],
        settlements: [
          {
            ...slopedCtx.village,
            padElevation: GROUND_Y,
            placements: [],
            village: {
              ...slopedCtx.village,
              lanes: [],
              plinths: [],
              props: wires,
              exclusionMasks: [],
            },
          },
        ],
      },
      () => true,
    );
    const writer = new GltfBinaryWriter();
    const meshes: GltfMesh[] = [];
    const nodes: GltfNode[] = [{ name: 't0' }, { name: 't1' }, { name: 't2' }];
    const res = appendCoalescedChunkScatter(
      placedWires.filter(isInstancedWorldProp),
      'sloped_chunk',
      writer,
      meshes,
      nodes,
      [0, 1, 2],
      { surface: testTable, solid: 0, emissive: -1 },
      propModels,
      true,
    );
    assert.equal(res.usesInstancing, false, 'sloped wires must coalesce rather than GPU-instance');
    const acc = writer.state.accessors[meshes[0]!.primitives[0]!.attributes.POSITION!]!;
    const bv = writer.state.bufferViews[acc.bufferView!]!;
    const bytes = writer.toUint8Array();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const [stride, base] = [bv.byteStride ?? 12, (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)];
    const verts = Array.from({ length: acc.count }, (_, v): [number, number, number] => {
      const o = base + v * stride;
      return [view.getFloat32(o, true), view.getFloat32(o + 4, true), view.getFloat32(o + 8, true)];
    });

    const [INS_LO, INS_HI] = [41 * 0.12, 42 * 0.12];
    for (let i = 0; i < wires.length; i += 1) {
      const [a, b] = [poles[i]!, poles[i + 1]!];
      assert.ok(Math.abs(b.position[1] - a.position[1]) > 0.3, 'poles sit at distinct elevations');
      for (const pole of [a, b]) {
        const [px, py, pz] = pole.position;
        const ys = verts
          .filter((v) => Math.abs(v[0] - px) <= 0.15 && Math.abs(v[2] - pz) <= 0.7)
          .map((v) => v[1]);
        assert.ok(ys.length > 0, `wire ${i} emits vertices at pole ${pole.id}`);
        assert.ok(
          Math.abs(Math.min(...ys) - (py + INS_LO)) <= 0.03 &&
            Math.abs(Math.max(...ys) - (py + INS_HI)) <= 0.03,
          `wire ${i} end Y [${Math.min(...ys).toFixed(3)}, ${Math.max(...ys).toFixed(3)}] matches ${pole.id}`,
        );
      }
    }
  }
};

run();
console.log('worldurbanclear tests ok');
