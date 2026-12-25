import type { DeclaredPreviewSpec } from '@ashfox/engine-core';
import type { RegionalFacts } from '@ashfox/engine-core/exports/regional';
import { CAMERA_LENS_LIMITS } from '../../../../packages/library/sdk/spec/camera';
import {
  DEFAULT_VIEW,
  type ViewOptions,
  type WorldObservationPayload,
} from '@ashfox/render-core/observation/contract';

export const worldIntent = (view: Pick<ViewOptions, 'resolvedCamera' | 'resolvedLook'>) => {
  const { resolvedCamera, resolvedLook } = view;
  if (!resolvedCamera || !resolvedLook) throw new Error('Missing resolved world preview');
  return { resolvedCamera, resolvedLook };
};

/** Azimuths (degrees) for cardinal world preview camera presets. */
export const WORLD_DIRECTIONAL_AZIMUTH: Partial<Record<ViewOptions['camera'], number>> = {
  front: 0,
  right: 90,
  back: 180,
  left: 270,
};

/** Merges a declared preview spec onto `DEFAULT_VIEW`. */
export const buildPreviewView = (spec?: DeclaredPreviewSpec): ViewOptions => {
  if (!spec) return DEFAULT_VIEW;
  const { name: _name, kind: _kind, ...fields } = spec;
  return {
    ...DEFAULT_VIEW,
    ...fields,
  };
};

/** Degrees of the default three-quarter view. */
const DEFAULT_AZIMUTH = (Math.atan2(-0.44, 0.46) * 180) / Math.PI;
/** A top view stands this many world sides up, well inside the far plane of the runtime. */
const TOP_DISTANCE_SIDES = 4.5;

const radians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Where the camera of a world view stands and the lens it looks through. */
export const resolveWorldViewCamera = (
  { min, max }: RegionalFacts['extent'],
  v: ViewOptions,
): Pick<WorldObservationPayload, 'camPos' | 'lookAt' | 'resolvedCamera'> => {
  const lens = worldIntent(v).resolvedCamera;
  const [width, depth] = [max[0] - min[0], max[2] - min[2]];
  const size = Math.max(width, depth);
  const [x, z] = [(min[0] + max[0]) / 2, (min[2] + max[2]) / 2];
  const zoom = Math.max(0.1, v.zoom ?? 1);
  if (v.camera === 'top') {
    // Straight down through a narrow lens from far up, north at the top, the whole area in frame.
    // Half the picture height in metres, with a hundredth of a margin.
    const half = (Math.max(depth, (width * v.height) / Math.max(1, v.width)) * 0.505) / zoom;
    const fov = Math.max(
      CAMERA_LENS_LIMITS.minFov,
      (Math.atan(half / (size * TOP_DISTANCE_SIDES)) * 360) / Math.PI,
    );
    const distance = half / Math.tan(radians(fov) / 2);
    return {
      camPos: [x, max[1] + distance, z + distance * 1e-4],
      lookAt: [x, max[1], z],
      resolvedCamera: { ...lens, fov },
    };
  }
  if (v.position && v.target) return { camPos: v.position, lookAt: v.target, resolvedCamera: lens };
  const preset = WORLD_DIRECTIONAL_AZIMUTH[v.camera];
  const azimuth = radians(v.azimuth ?? preset ?? DEFAULT_AZIMUTH);
  const [sin, cos] = [Math.sin(azimuth), Math.cos(azimuth)];
  // Near the edge of the world, so that its closest tiles are the finest ones.
  const edge = size / 2 / Math.max(Math.abs(sin), Math.abs(cos));
  const distance = Math.min((edge * 0.66) / zoom, edge * 0.72);
  const offset = Math.min(size * 0.04, distance * 0.25);
  const lookY = min[1] + (max[1] - min[1]) * 0.35;
  const clearY = max[1] + Math.max(8, size * 0.06);
  const elevation = v.elevation ?? (preset !== undefined ? 14 : undefined);
  const rise =
    elevation === undefined
      ? ((clearY - lookY) * distance) / ((edge * 0.66) / zoom)
      : distance * Math.tan(radians(Math.min(89, Math.max(-89, elevation))));
  return {
    camPos: [x + sin * distance, Math.max(clearY, lookY + rise), z + cos * distance],
    lookAt: [x - sin * offset, lookY, z - cos * offset],
    resolvedCamera: lens,
  };
};
