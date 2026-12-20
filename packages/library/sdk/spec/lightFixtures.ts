import { WORLD_LIGHT_SEED } from '../content/lightFixtures';

/** A world light names a fixture registered before compilation or loading. */
export type WorldLightFixture = string;

function createWorldLightRegistry() {
  const fixtures = new Map<
    WorldLightFixture,
    Readonly<{ id: WorldLightFixture; weight: number; halo: boolean }>
  >();
  function register(id: WorldLightFixture, weight: number, halo = false): void {
    if (typeof id !== 'string' || !id.trim() || id !== id.trim())
      throw new Error('Expected a nonempty fixture ID without surrounding whitespace');
    if (!Number.isFinite(weight) || weight <= 0)
      throw new Error(`Expected a positive finite ranking weight for fixture "${id}"`);
    if (typeof halo !== 'boolean')
      throw new Error(`Expected boolean halo eligibility for fixture "${id}"`);
    if (fixtures.has(id)) throw new Error(`Fixture "${id}" is already registered`);
    fixtures.set(id, Object.freeze({ id, weight, halo }));
  }
  for (const [id, weight, halo] of WORLD_LIGHT_SEED) register(id, weight, halo);
  return Object.freeze({
    register,
    require(id: WorldLightFixture, owner = 'World light') {
      const fixture = fixtures.get(id);
      if (!fixture) throw new Error(`${owner} has unknown "fixture" ${JSON.stringify(id)}`);
      return fixture;
    },
    entries: () =>
      Array.from(fixtures.values(), ({ id, weight }) => [id, weight] as const).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
  });
}

/** Register once before generating the SDK. Generated runtimes can also register local entries. */
export const worldLightFixtures = createWorldLightRegistry();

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
  outdoorRadius: 1.65,
  interiorRadius: 1.25,
  reserveShare: 8,
  offViewWeight: 0.3,
  minForward: 1e-4,
  viewStart: -0.25,
  viewEnd: 0.5,
});

/** Canonical proportions for lowering open metal lattice cages around recessed emissive cores. */
export const WORLD_LATTICE_FIXTURE = Object.freeze({
  roles: Object.freeze(['street_lamp', 'door_lantern'] as const),
  postRatio: 0.1,
  railRatio: 0.09,
  coreInsetRatio: 0.18,
  coreHeightRatio: 0.62,
  minApertureRatio: 0.4,
  lod2CoreScale: 1.18,
});

export const isLatticeFixtureRole = (fixture: string | undefined): boolean =>
  fixture !== undefined && (WORLD_LATTICE_FIXTURE.roles as readonly string[]).includes(fixture);
