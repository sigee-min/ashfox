import type { AshfoxEntityWorld, AshfoxManifestAsset } from '../../../library/sdk/three/core/types';

/** Runtime fixture data before the wire envelope and required file records are added. */
export interface RuntimeManifestFixture {
  readonly name?: string;
  readonly assets: readonly (Omit<AshfoxManifestAsset, 'files'> & {
    readonly clips?: readonly { readonly name: string; readonly durationSeconds: number }[];
  })[];
}

const zero = [0, 0, 0] as const;
export const colliders = {
  profile: 'prop',
  aabb: { min: zero, max: zero },
  colliders: [],
} as const;
/**
 * Wraps SDK test fixture assets in a canonical `ashfox-game-assets` wire
 * envelope (`packages/library/sdk/spec/gameManifest.ts`): the wire `format`/`version`,
 * the kind fields a fixture omits, and one placeholder file record per asset.
 * Fixture fields always win, so a test can still assert on its own values.
 */
const gltf = { coordinateSystem: 'gltf2', requiredExtensions: [] };
const KIND_WIRE_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  model: { ...gltf, colliders, unitsPerMeter: 1, clips: [] },
  vfx: {
    markStartSeconds: 0,
    ...gltf,
    vfxSpec: 'fixture.vfx.json',
  },
  sprite: {},
  sound: {},
  structure: { colliders },
  world: { coordinateSystem: 'gltf2' },
};

export const gameWireFixture = <T extends { readonly id: string; readonly kind: string }>(
  assets: readonly T[],
  extra: Readonly<Record<string, unknown>> = {},
) => ({
  format: 'ashfox-game-assets' as const,
  version: 1 as const,
  ...extra,
  assets: assets.map((asset) => ({
    ...KIND_WIRE_DEFAULTS[asset.kind],
    files: [{ path: `${asset.id}.bin`, sha256: '0'.repeat(64), byteLength: 0 }],
    ...asset,
  })),
});

/** Explicit dry owner for actor-only SDK tests; world ownership is not under test. */
export const dryWorld: AshfoxEntityWorld = {
  bindDynamicEntity: () => () => {},
  queryWetExposureAt: () => 1,
};
