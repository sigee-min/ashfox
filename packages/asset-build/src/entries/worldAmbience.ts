import {
  compileAmbienceSoundAssets,
  resolveWorldAmbience,
} from '@ashfox/engine-core/exports/regional';
import type { Snapshot } from '../bundle/contract';
import { compileNodeBundle as compileBundle } from '../node/compile';
import type { WorldAmbienceAdapter } from '../packs/game/contract';

export const worldAmbience: WorldAmbienceAdapter = {
  resolveWorldAmbience,
  compileAmbienceSoundAssets,
};

export const compileNodeBundle = (
  snapshot: Snapshot,
  toolchain: string,
  signal?: AbortSignal,
  options?: Parameters<typeof compileBundle>[3],
) => compileBundle(snapshot, toolchain, signal, options, worldAmbience);
