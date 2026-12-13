import {
  resolveWorldCameraFraming,
  type DeclaredPreviewSpec,
  type WorldProduct,
  type WorldViewFrustum,
} from '@ashfox/engine-core';
import { DEFAULT_VIEW, type ViewOptions } from '@ashfox/render-core/observation/contract';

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

/** Single authority for resolving a world preview view's camera frustum for prepare and render. */
export const resolveWorldViewCamera = (world: WorldProduct, v: ViewOptions): WorldViewFrustum => {
  const presetAzimuth = WORLD_DIRECTIONAL_AZIMUTH[v.camera];
  const { camPos, lookAt } =
    v.position && v.target
      ? { camPos: v.position, lookAt: v.target }
      : resolveWorldCameraFraming(world, {
          azimuth: v.azimuth ?? presetAzimuth,
          elevation: v.elevation ?? (presetAzimuth !== undefined ? 14 : undefined),
          zoom: v.zoom,
          transparent: v.background === 'transparent',
        });
  return {
    camPos,
    lookAt,
    fovDeg: worldIntent(v).resolvedCamera.fov,
    aspect: v.width / Math.max(1, v.height),
  };
};
