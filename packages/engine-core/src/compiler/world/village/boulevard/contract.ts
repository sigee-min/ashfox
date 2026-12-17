import type { WorldBoulevardMedian } from '../../../../project/world/boulevard/contract';

export type BoulevardSide = 'left' | 'right';

export const BOULEVARD_FURNITURE_KINDS = [
  'lamp',
  'bus_stop',
  'subway_exit',
  'bollard',
  'bench',
  'signal',
  'ped_signal',
  'guardrail',
  'planter',
] as const;
export type BoulevardFurnitureKind = (typeof BOULEVARD_FURNITURE_KINDS)[number];

export interface BoulevardTerrainInput {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly chunkSize: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
}

export interface BoulevardGradeSample {
  readonly station: number;
  readonly y: number;
}

export interface BoulevardLane {
  readonly index: number;
  readonly side: BoulevardSide;
  readonly direction: 1 | -1;
  readonly innerOffset: number;
  readonly outerOffset: number;
  readonly centerOffset: number;
  readonly width: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardMedianSection {
  readonly kind: WorldBoulevardMedian;
  readonly width: number;
  readonly halfWidth: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardSidewalk {
  readonly side: BoulevardSide;
  readonly width: number;
  readonly curbHeightM: number;
  readonly curbOffset: number;
  readonly outerOffset: number;
  readonly curbLine: readonly [readonly [number, number], readonly [number, number]];
  readonly walkBand: readonly (readonly [number, number])[];
  readonly furnitureBand: readonly (readonly [number, number])[];
  readonly frontageLine: readonly [readonly [number, number], readonly [number, number]];
}

export interface BoulevardTreePit {
  readonly tree?: import('../../contractCivil').WorldCompiledPoi;
  readonly skipped?: string;
  readonly id: string;
  readonly side: BoulevardSide;
  readonly station: number;
  readonly offset: number;
  readonly position: readonly [number, number, number];
  readonly size: number;
}

export interface BoulevardFurnitureSlot {
  readonly id: string;
  readonly prop: import('../../contractCivil').WorldCompiledPoi;
  readonly kind: BoulevardFurnitureKind;
  readonly side: BoulevardSide | 'median';
  readonly station: number;
  readonly offset: number;
  readonly position: readonly [number, number, number];
  readonly halfLength: number;
  readonly halfWidth: number;
}

export interface BoulevardStopBar {
  readonly side: BoulevardSide;
  readonly station: number;
  readonly polygon: readonly (readonly [number, number])[];
}

export interface BoulevardCrossing {
  readonly station: number;
  readonly zebraWidth: number;
  readonly stopBarOffset: number;
  readonly zebraPolygon: readonly (readonly [number, number])[];
  readonly stopBars: readonly [BoulevardStopBar, BoulevardStopBar];
  readonly signalAnchors: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
  ];
}

export interface BoulevardFrontage {
  readonly polylines: readonly [
    readonly [readonly [number, number], readonly [number, number]],
    readonly [readonly [number, number], readonly [number, number]],
  ];
  readonly depth: number;
}

export interface BoulevardLayout {
  readonly name: string;
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly length: number;
  readonly axis: readonly [number, number];
  readonly right: readonly [number, number];
  readonly laneCount: 6 | 8;
  readonly laneWidth: number;
  readonly medianWidth: number;
  readonly sidewalkWidth: number;
  readonly totalWidth: number;
  readonly gradeProfile: readonly BoulevardGradeSample[];
  readonly carriageways: readonly BoulevardLane[];
  readonly median: BoulevardMedianSection;
  readonly sidewalks: readonly [BoulevardSidewalk, BoulevardSidewalk];
  readonly crossings: readonly Omit<BoulevardCrossing, 'signalAnchors'>[];
  readonly frontage: BoulevardFrontage;
}

export interface BoulevardSection extends BoulevardLayout {
  readonly treePits: readonly BoulevardTreePit[];
  readonly furnitureSlots: readonly BoulevardFurnitureSlot[];
  readonly crossings: readonly BoulevardCrossing[];
}
