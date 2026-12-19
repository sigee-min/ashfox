import type {
  AshfoxEntityWorld,
  AshfoxManifestAsset,
} from '../../../../packages/library/sdk/three/core/types';

/** Runtime fixture data before the wire envelope and required file records are added. */
export interface RuntimeManifestFixture {
  readonly name?: string;
  readonly assets: readonly (Omit<AshfoxManifestAsset, 'files'> & {
    readonly clips?: readonly { readonly name: string; readonly durationSeconds: number }[];
  })[];
}

/**
 * Wraps SDK test fixture assets in a canonical `ashfox-game-assets` wire
 * envelope (`packages/library/sdk/spec/gameManifest.ts`): the wire `format`/`version`,
 * the kind fields a fixture omits, and one placeholder file record per asset.
 * Fixture fields always win, so a test can still assert on its own values.
 */
const KIND_WIRE_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  model: { coordinateSystem: 'gltf2', unitsPerMeter: 1, clips: [], requiredExtensions: [] },
  vfx: { coordinateSystem: 'gltf2', requiredExtensions: [], vfxSpec: 'fixture.vfx.json' },
  sprite: {},
  sound: {},
  structure: {},
  world: { coordinateSystem: 'gltf2', size: 64, chunkSize: 64, chunkCount: 1 },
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
