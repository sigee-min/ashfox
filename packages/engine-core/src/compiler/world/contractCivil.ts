export interface WorldGatePortal {
  readonly id: string;
  readonly roadName: string;
  readonly position: readonly [number, number, number];
  readonly outwardDir: readonly [number, number];
  readonly width: number;
}

export interface WorldCompiledRetainingWall {
  readonly id: string;
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly thickness: number;
  readonly style: 'masonry' | 'quay';
}

export interface WorldCompiledStaircase {
  readonly id: string;
  readonly start: readonly [number, number, number];
  readonly end: readonly [number, number, number];
  readonly width: number;
  readonly stepCount: number;
}

export interface WorldCompiledFortification {
  readonly perimeter: readonly (readonly [number, number])[];
  readonly wallSegments: readonly {
    readonly id: string;
    readonly start: readonly [number, number];
    readonly end: readonly [number, number];
    readonly baseY: number;
    readonly topY: number;
    readonly thickness: number;
  }[];
  readonly towers: readonly {
    readonly id: string;
    readonly pos: readonly [number, number];
    readonly baseY: number;
    readonly topY: number;
    readonly radius: number;
    readonly kind: 'corner' | 'interval' | 'gate_flank';
  }[];
  readonly gatehouses: readonly {
    readonly id: string;
    readonly roadName: string;
    readonly pos: readonly [number, number];
    readonly facingDeg: number;
    readonly portalWidth: number;
    readonly baseY: number;
    readonly topY: number;
  }[];
}

export interface WorldCompiledQuay {
  readonly id: string;
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  readonly topY: number;
  readonly bottomY: number;
  readonly pierDir?: readonly [number, number];
  readonly pierLength?: number;
}

export interface WorldCompiledFarmPlot {
  readonly id: string;
  readonly parcelId: string;
  readonly center: readonly [number, number];
  readonly facingDeg: number;
  readonly size: readonly [number, number];
  readonly elevation: number;
  readonly cropKind: 'grain' | 'greens' | 'orchard' | 'pasture';
}

export interface WorldInfrastructureCollider {
  readonly id: string;
  readonly kind:
    | 'wall'
    | 'tower'
    | 'gate_pier'
    | 'gate_lintel'
    | 'retaining_wall'
    | 'quay'
    | 'cave_floor'
    | 'cave_wall'
    | 'cave_ceiling'
    | 'portal_arch';
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly yawDeg: number;
}
