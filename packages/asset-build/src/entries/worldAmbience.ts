import {
  compileAmbienceSoundAssets,
  readWorldManifest,
  resolveWorldAmbience,
} from '@ashfox/engine-core/exports/world';
import type { Snapshot } from '../bundle/contract';
import { compileNodeBundle as compileBundle } from '../node/compile';
import type { WorldAmbienceAdapter } from '../packs/game/contract';

export const worldAmbience: WorldAmbienceAdapter = {
  readManifestAmbience: (manifest) => readWorldManifest(manifest).ambience,
  resolveWorldAmbience,
  compileAmbienceSoundAssets,
};

export const compileNodeBundle = (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: Parameters<typeof compileBundle>[3],
) => compileBundle(snapshot, toolchain, signal, options, worldAmbience);
