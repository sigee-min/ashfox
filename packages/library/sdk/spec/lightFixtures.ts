export interface WorldLightAppearance {
  readonly id: string;
  readonly weight: number;
  readonly halo: boolean;
}

export const isLightAppearance = (value: unknown): value is WorldLightAppearance => {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
  const { id, weight, halo } = value as Partial<WorldLightAppearance>;
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.trim() === id &&
    typeof weight === 'number' &&
    Number.isFinite(weight) &&
    weight > 0 &&
    typeof halo === 'boolean'
  );
};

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
