import { alcoveForms } from '../../../../../library/sdk/language/interior';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type AlcoveKind,
  type AlcoveVolumeSpec,
  type InteriorRoomInput,
} from './contract';

const U = SUBVOXEL_UNITS_PER_BLOCK;

export type ProjectedAlcoveForm = 'firebox' | 'altar' | 'niche';

export interface ProjectedAlcoveSpan {
  readonly form: ProjectedAlcoveForm;
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  readonly uMin: number;
  readonly uMax: number;
  readonly projDepth: number;
}

const PROJECTED_ALCOVE_MIN_SPAN: Readonly<Record<ProjectedAlcoveForm, readonly [number, number]>> =
  {
    firebox: [14, 16],
    altar: [12, 27],
    niche: [4, 6],
  };

const projectedAlcoveForm = (kind: AlcoveKind): ProjectedAlcoveForm => {
  if (kind === alcoveForms.firebox) return 'firebox';
  if (kind === 'altar' || kind === alcoveForms.votive) return 'altar';
  return 'niche';
};

/** Single canonical clipped-span policy for projected alcove and hearth emitters. */
export const resolveProjectedAlcoveSpan = (
  room: InteriorRoomInput,
  spec: AlcoveVolumeSpec,
  ax: boolean,
  u0: number,
  u1: number,
  y0: number,
  y1: number,
): ProjectedAlcoveSpan | null => {
  const form = projectedAlcoveForm(spec.alcove_kind);
  const effY0 =
    form === 'niche' && (spec.y_offset_16 ?? 0) === 0 && y1 - y0 >= 2 * U ? y0 + 12 : y0;
  const [minU, minY] = PROJECTED_ALCOVE_MIN_SPAN[form];
  if (u1 - u0 < minU || y1 - effY0 < minY) return null;
  const projDepth =
    form === 'firebox'
      ? Math.min(10, Math.max(6, spec.depth_16 ?? 8))
      : form === 'altar'
        ? Math.min(10, Math.max(7, spec.depth_16 ?? 8))
        : Math.min(8, Math.max(6, spec.depth_16 ?? 6));
  const uMin = ((ax ? room.bounds_from[0] : room.bounds_from[2]) + 1) * U;
  const uMax = (ax ? room.bounds_to[0] : room.bounds_to[2]) * U;
  return { form, u0, u1, y0: effY0, y1, uMin, uMax, projDepth };
};

export const alcoveFixture = (kind: AlcoveKind) =>
  projectedAlcoveForm(kind) === 'altar' || kind === 'display' || kind === 'tokonoma'
    ? 'recess'
    : 'inset';
