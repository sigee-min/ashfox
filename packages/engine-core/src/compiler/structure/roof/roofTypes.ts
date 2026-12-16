import type { BlockState } from '../../../project/structure/block';
import type {
  IntVec3,
  MirrorAxis,
  RoofChimneySpec,
  RoofDormerSpec,
  RoofPitch,
  RoofStyle,
} from '../../../project/structure/contract';

export type VoxelSetter = (
  x: number,
  y: number,
  z: number,
  state: BlockState,
  assetAlias: string | null,
) => void;

export type VoxelCarver = (x: number, y: number, z: number) => void;

export type StateResolver = (
  keyOrState: string,
  ownerPath: string,
  pos?: IntVec3,
) => {
  readonly definition: import('../tiles/catalog').BlockRecord['value'] | undefined;
  readonly state: BlockState;
  readonly assetAlias: string | null;
};

export interface RoofVoxelAccess {
  readonly blocks: import('../tiles/catalog').BlockCatalog;
  readonly canPlace: (
    x: number,
    y: number,
    z: number,
    kind: 'roof' | 'gable' | 'soffit',
  ) => boolean;
  readonly readVoxel: (x: number, y: number, z: number) => BlockState | null;
  readonly inBounds: (x: number, y: number, z: number) => boolean;
  readonly prevRoofMaxY: (x: number, z: number) => number;
  readonly isInsideRoom: (x: number, y: number, z: number) => boolean;
  readonly forcePut: (
    x: number,
    y: number,
    z: number,
    state: BlockState,
    assetAlias: string | null,
  ) => void;
}

export interface RoofOpInput {
  readonly blocks: import('../tiles/catalog').BlockCatalog;
  readonly style: RoofStyle;
  readonly axis: MirrorAxis;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly overhang: number;
  readonly pitch: RoofPitch;
  readonly stair: string;
  readonly trim?: string;
  readonly ridge: string;
  readonly gable?: string;
  readonly underEave?: boolean;
  readonly battlement?: boolean;
  readonly access?: RoofVoxelAccess;
  readonly dormers?: readonly RoofDormerSpec[];
  readonly chimneys?: readonly RoofChimneySpec[];
}

export interface AbuttingGableEnds {
  readonly abutMin: boolean;
  readonly abutMax: boolean;
}

export interface RoofEmitResult {
  readonly min: IntVec3;
  readonly max: IntVec3;
  readonly hasTrim: boolean;
  readonly dormerCount: number;
  readonly chimneyCount: number;
  readonly chimneyTops: readonly IntVec3[];
  readonly peakY: number;
}
