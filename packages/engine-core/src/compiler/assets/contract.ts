import type { RegionalLeaf } from '../../../../library/sdk/spec/regionalIndex';
import type { CompiledAnchor } from '../../hooks/contract';
import type { ModelAabb } from '../../model/collider';
import type { AssetTraits } from '../../project/program/syntax/schemas';
export type Aabb = ModelAabb;
/** Union of half-open ranges of metre cells. Storage is independent of coordinate magnitude. */
export type CellMask = readonly (readonly [x0: number, z0: number, x1: number, z1: number])[];
export interface SupportRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly y: number;
}
export interface PartTravel extends Pick<RegionalLeaf, 'axis' | 'pivot' | 'motion'> {
  readonly lo: number;
  readonly hi: number;
}
export type ProfileSocket = CompiledAnchor;
export interface AssetProfile extends AssetTraits {
  readonly id: string;
  readonly bounds: Aabb;
  readonly collisionBoxes?: readonly Aabb[];
  readonly furniture?: readonly (Aabb & { readonly travel?: PartTravel })[];
  readonly footprint: CellMask;
  readonly supportSurfaces: readonly SupportRect[];
  readonly sockets: readonly ProfileSocket[];
}
