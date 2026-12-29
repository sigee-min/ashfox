import { interiorKinds, type LightEmission } from '../../structure/interiorKinds';
import { enm, modSchema, num, opt, req } from './schemaDsl';

/** Canonical linear emission record shared across blocks, surfaces, bakers, and runtimes. */
export interface EmissionRecord {
  readonly kind?: LightEmission;
  /** Linear scene-unit intensity (`>= 0`). Zero emits no light. */
  readonly intensity: number;
  /** Linear nonnegative RGB emission colour. */
  readonly color: readonly [number, number, number];
  /** Emission influence radius in metres (`>= 0`). Zero emits no light. */
  readonly radius: number;
}

const VEC3_NONNEG = { kind: 'vec3', unit: 'none', min: 0 } as const;

export const emissionSchema = modSchema(
  'emission',
  'Physical linear emission',
  'kind = lantern; intensity = 1.2; color = (1, 0.6308, 0.2159); radius = 8m;',
  {
    kind: opt(
      enm(interiorKinds.emission),
      'Fixture behaviour. Omit for a steady light without fixture effects.',
    ),
    intensity: req(num(0), 'Emission intensity in linear scene units.'),
    color: req(VEC3_NONNEG, 'Linear nonnegative RGB emission colour.'),
    radius: req(num(0, undefined, 'metre'), 'Emission radius in metres.'),
  },
  { name: 'WarmLantern' },
);

/** Emits any HDR/surface or direct light contribution. */
export const emissionEmits = (
  emission: EmissionRecord | null | undefined,
): emission is EmissionRecord =>
  Boolean(
    emission &&
    emission.intensity > 0 &&
    (emission.color[0] > 0 || emission.color[1] > 0 || emission.color[2] > 0),
  );

/** Emits a finite-radius point/baked light seed. */
export const emissionEmitsPointLight = (
  emission: EmissionRecord | null | undefined,
): emission is EmissionRecord => emissionEmits(emission) && emission.radius > 0;
