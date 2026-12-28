/** World-space box a viewer stands inside to be in the room or cave stretch a light serves. */
export interface WorldLightEnclosure {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

/** Pool selection and descriptor defaults projected into native SDKs at generation time. */
export const WORLD_POINT_LIGHT = Object.freeze({
  shadow: true,
  binMetres: 24,
  activeRange: 84,
  mountPrecision: 1024,
  outdoorRadius: 1.0,
  interiorRadius: 1.0,
  reserveShare: 8,
  offViewWeight: 0.3,
  minForward: 1e-4,
  viewStart: -0.25,
  viewEnd: 0.5,
});
