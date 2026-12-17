import type { PlacementResolver } from '../../placement';
import { deepFreeze } from '../../../../immutable';
import type {
  WorldBoulevardMedian,
  WorldBoulevardSpec,
} from '../../../../project/world/boulevard/contract';
import type {
  BoulevardLayout,
  BoulevardLane,
  BoulevardMedianSection,
  BoulevardSection,
  BoulevardSide,
  BoulevardSidewalk,
  BoulevardStopBar,
  BoulevardTerrainInput,
} from './contract';
import { buildAxisFrame, buildGradeProfile, stripQuad, worldPoint, type AxisFrame } from './frame';
import { placeBoulevardFurniture, type BoulevardDressing } from './furniture';

export type {
  BoulevardCrossing,
  BoulevardLayout,
  BoulevardFurnitureKind,
  BoulevardFurnitureSlot,
  BoulevardGradeSample,
  BoulevardLane,
  BoulevardMedianSection,
  BoulevardSection,
  BoulevardSide,
  BoulevardSidewalk,
  BoulevardStopBar,
  BoulevardTerrainInput,
  BoulevardTreePit,
} from './contract';

const FURNITURE_BAND_WIDTH = 2.0;
const ZEBRA_WIDTH = 4.0;
const STOP_BAR_OFFSET = 3.5;
const STOP_BAR_DEPTH = 0.8;

const buildCarriageways = (
  frame: AxisFrame,
  lanes: 6 | 8,
  laneWidth: number,
  medianHalf: number,
): readonly BoulevardLane[] => {
  const halfLanes = lanes / 2;
  const out: BoulevardLane[] = [];
  for (let i = 0; i < halfLanes; i += 1) {
    const inner = -(medianHalf + i * laneWidth);
    const outer = -(medianHalf + (i + 1) * laneWidth);
    out.push({
      index: i,
      side: 'left',
      direction: -1,
      innerOffset: inner,
      outerOffset: outer,
      centerOffset: (inner + outer) * 0.5,
      width: laneWidth,
      polygon: stripQuad(frame, 0, frame.length, outer, inner),
    });
  }
  for (let i = 0; i < halfLanes; i += 1) {
    const inner = medianHalf + i * laneWidth;
    const outer = medianHalf + (i + 1) * laneWidth;
    out.push({
      index: halfLanes + i,
      side: 'right',
      direction: 1,
      innerOffset: inner,
      outerOffset: outer,
      centerOffset: (inner + outer) * 0.5,
      width: laneWidth,
      polygon: stripQuad(frame, 0, frame.length, inner, outer),
    });
  }
  return out;
};

const buildSidewalk = (
  frame: AxisFrame,
  side: BoulevardSide,
  curbOffset: number,
  sidewalkWidth: number,
  frontageSetback: number,
  curbHeightM: number,
): BoulevardSidewalk => {
  const sign = side === 'right' ? 1 : -1;
  const curb = sign * curbOffset;
  const furnEdge = sign * (curbOffset + FURNITURE_BAND_WIDTH);
  const outer = sign * (curbOffset + sidewalkWidth);
  const frontage = sign * (curbOffset + sidewalkWidth + frontageSetback);
  const [f0, f1] = sign > 0 ? [curb, furnEdge] : [furnEdge, curb];
  const [w0, w1] = sign > 0 ? [furnEdge, outer] : [outer, furnEdge];
  return {
    side,
    width: sidewalkWidth,
    curbHeightM,
    curbOffset,
    outerOffset: curbOffset + sidewalkWidth,
    curbLine: [worldPoint(frame, 0, curb), worldPoint(frame, frame.length, curb)],
    furnitureBand: stripQuad(frame, 0, frame.length, f0, f1),
    walkBand: stripQuad(frame, 0, frame.length, w0, w1),
    frontageLine: [worldPoint(frame, 0, frontage), worldPoint(frame, frame.length, frontage)],
  };
};

const buildMedian = (
  frame: AxisFrame,
  kind: WorldBoulevardMedian,
  width: number,
): BoulevardMedianSection => {
  const halfWidth = width * 0.5;
  return {
    kind,
    width,
    halfWidth,
    polygon: stripQuad(frame, 0, frame.length, -halfWidth, halfWidth),
  };
};

const buildSidewalks = (
  frame: AxisFrame,
  curbOffset: number,
  spec: WorldBoulevardSpec,
  curb: number,
): readonly [BoulevardSidewalk, BoulevardSidewalk] => [
  buildSidewalk(frame, 'left', curbOffset, spec.sidewalkWidth, spec.frontageSetback, curb),
  buildSidewalk(frame, 'right', curbOffset, spec.sidewalkWidth, spec.frontageSetback, curb),
];

const buildCrossings = (
  frame: AxisFrame,
  stations: readonly number[],
  medianHalf: number,
  curbOffset: number,
): BoulevardLayout['crossings'] =>
  stations.map((station) => {
    const z0 = Math.max(0, station - ZEBRA_WIDTH * 0.5);
    const z1 = Math.min(frame.length, station + ZEBRA_WIDTH * 0.5);
    const leftStopStation = Math.min(frame.length, station + STOP_BAR_OFFSET);
    const rightStopStation = Math.max(0, station - STOP_BAR_OFFSET);
    const leftStopBar: BoulevardStopBar = {
      side: 'left',
      station: leftStopStation,
      polygon: stripQuad(
        frame,
        leftStopStation - STOP_BAR_DEPTH * 0.5,
        leftStopStation + STOP_BAR_DEPTH * 0.5,
        -curbOffset,
        -medianHalf,
      ),
    };
    const rightStopBar: BoulevardStopBar = {
      side: 'right',
      station: rightStopStation,
      polygon: stripQuad(
        frame,
        rightStopStation - STOP_BAR_DEPTH * 0.5,
        rightStopStation + STOP_BAR_DEPTH * 0.5,
        medianHalf,
        curbOffset,
      ),
    };
    return {
      station,
      zebraWidth: ZEBRA_WIDTH,
      stopBarOffset: STOP_BAR_OFFSET,
      zebraPolygon: stripQuad(frame, z0, z1, -curbOffset, curbOffset),
      stopBars: [leftStopBar, rightStopBar],
    };
  });

/**
 * Deterministic cross-section planner (SSOT) for a straight 6-8 lane arterial boulevard.
 * All downstream phases consume `BoulevardSection` without re-deriving offsets.
 */
export const planBoulevard = (
  spec: WorldBoulevardSpec,
  terrain: BoulevardTerrainInput,
  theme: BoulevardDressing['theme'],
): BoulevardLayout => {
  const frame = buildAxisFrame(spec.from, spec.to);
  const medianHalf = spec.medianWidth * 0.5;
  const curbOffset = medianHalf + (spec.lanes / 2) * spec.laneWidth;
  const gradeProfile = buildGradeProfile(frame, terrain, theme.slope);
  const sidewalks = buildSidewalks(frame, curbOffset, spec, theme.curb);
  const crossings = buildCrossings(frame, spec.crossings, medianHalf, curbOffset);

  return deepFreeze({
    name: spec.name,
    from: spec.from,
    to: spec.to,
    length: frame.length,
    axis: frame.axis,
    right: frame.right,
    laneCount: spec.lanes,
    laneWidth: spec.laneWidth,
    medianWidth: spec.medianWidth,
    sidewalkWidth: spec.sidewalkWidth,
    totalWidth: spec.medianWidth + spec.lanes * spec.laneWidth + 2 * spec.sidewalkWidth,
    gradeProfile,
    carriageways: buildCarriageways(frame, spec.lanes, spec.laneWidth, medianHalf),
    median: buildMedian(frame, spec.median, spec.medianWidth),
    sidewalks,
    crossings,
    frontage: {
      polylines: [sidewalks[0].frontageLine, sidewalks[1].frontageLine] as const,
      depth: spec.frontageSetback,
    },
  });
};

export const furnishSection = (
  section: BoulevardLayout,
  spec: WorldBoulevardSpec,
  resolver: PlacementResolver,
  seed: number,
  file: string,
  dressing: BoulevardDressing,
): BoulevardSection => {
  const { treePits, slots, crossingSignals } = placeBoulevardFurniture(
    section,
    resolver,
    spec,
    section.sidewalks[0].curbOffset,
    seed,
    file,
    dressing,
  );
  return deepFreeze({
    ...section,
    treePits,
    furnitureSlots: slots,
    crossings: section.crossings.map((crossing, i) => ({
      ...crossing,
      signalAnchors: crossingSignals[i]!,
    })),
  });
};
