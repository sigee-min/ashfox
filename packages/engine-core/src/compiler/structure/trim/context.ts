import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { MeshCtx } from '../mesh/batch';
import type { LocalBoxSpec } from '../mesh/subvoxelBox';
import type { TrimProfile } from './trimProfile';

export type V3 = readonly [number, number, number];

export type TrimBoxEmitter = (
  pos: V3,
  sample: V3,
  spec: LocalBoxSpec,
  tile: string,
  skipMask: number,
) => number;

export interface TrimOrientedQuad {
  readonly v0: Vec3;
  readonly v1: Vec3;
  readonly v2: Vec3;
  readonly v3: Vec3;
  readonly normal: Vec3;
  readonly uvs: readonly number[];
}

export type TrimStrutEmitter = (
  tile: string,
  quads: readonly TrimOrientedQuad[],
  sample: V3,
  direction: CardinalFacing,
) => number;

export interface TrimCtx {
  readonly ctx: Pick<MeshCtx, 'grid' | 'descriptors' | 'maxY' | 'parsedStates'>;
  readonly emitStrut: TrimStrutEmitter;
  readonly emitBox: TrimBoxEmitter;
  readonly profile: TrimProfile;
}
