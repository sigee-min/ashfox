import { structureFrameOffset } from '../structure/meta/frame';
import { cacheBlockState } from '../structure/mesh/faceTexture';
import type { TrimOrientedQuad } from '../structure/trim/trimEaves';
import { writeSpecBoxBounds } from '../structure/mesh/batch';
import { describeBlockState, type BlockDescriptor } from '../structure/tiles/blocks';
import { emitTrimBoxes } from '../structure/trim/trim';
import type { StructureGrid } from '../structure/contract';
import type { Vec3 } from '../../model/identity';
type DraftVec = [number, number, number];
interface LocalBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly tile: string;
  readonly skip: number;
}

export interface OrientedTrim {
  readonly kind: 'oriented';
  readonly tile: string;
  readonly quad: TrimOrientedQuad;
}

export type LocalTrim = LocalBoxTrim | OrientedTrim;

export const mapTrimQuad = (
  quad: TrimOrientedQuad,
  map: (point: Vec3) => Vec3,
  normal: Vec3,
): TrimOrientedQuad => ({
  v0: map(quad.v0),
  v1: map(quad.v1),
  v2: map(quad.v2),
  v3: map(quad.v3),
  normal,
  uvs: quad.uvs,
});

export const facadeTrim = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): readonly LocalTrim[] => {
  const result: LocalTrim[] = [];
  const [, dy] = structureFrameOffset(grid);
  const ctx = {
    grid,
    descriptors,
    parsedStates: grid.states.map(cacheBlockState),
    maxY: grid.size[1],
  };
  emitTrimBoxes(
    ctx,
    (pos, _sample, spec, tile, skip) => {
      const low: DraftVec = [0, 0, 0];
      const high: DraftVec = [0, 0, 0];
      writeSpecBoxBounds(low, high, pos, spec, grid.size[0] / 2, grid.size[2] / 2);
      low[1] += dy;
      high[1] += dy;
      result.push({ kind: 'box', low, high, tile, skip });
      return 1;
    },
    (tile, quads) => {
      const shift = ([x, y, z]: Vec3): Vec3 => [x, y + dy, z];
      for (const quad of quads) {
        result.push({
          kind: 'oriented',
          tile,
          quad: mapTrimQuad(quad, shift, quad.normal),
        });
      }
      return quads.length;
    },
  );
  return result;
};
