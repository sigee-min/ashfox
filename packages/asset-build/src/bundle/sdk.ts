import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SDK_TARGETS,
  generateRuntimeSdk,
  type GeneratedSdkFile,
  type HookSchemaDecl,
  type SdkTarget,
} from '@ashfox/engine-core/exports/nonWorld';
import { compareText } from '@ashfox/internal-contracts';
import type { Catalog } from './contract';

declare const ASHFOX_LOAD_VOXEL_MODULE: (() => Uint8Array) | undefined;
export const loadVoxelModule = () =>
  typeof ASHFOX_LOAD_VOXEL_MODULE === 'function'
    ? ASHFOX_LOAD_VOXEL_MODULE()
    : readFileSync(join(__dirname, '../../../library/sdk/voxel-core/generated/ashfox-voxel.wasm'));

type BundleSdkFile = Omit<GeneratedSdkFile, 'content'> & {
  readonly content: string | Uint8Array;
};

declare const ASHFOX_LOAD_THREE_TRANSCODER:
  | (() => readonly { readonly fileName: string; readonly content: string | Uint8Array }[])
  | undefined;

export const normalizeSdkTargets = (targets: readonly SdkTarget[]): readonly SdkTarget[] => {
  const chosen = new Set(targets);
  return SDK_TARGETS.filter((target) => chosen.has(target));
};

/** The Basis transcoder a Three.js page reads KTX2 textures with, where this build carries it. */
export const threeTranscoderFiles = (): readonly BundleSdkFile[] => {
  if (typeof ASHFOX_LOAD_THREE_TRANSCODER !== 'function') return [];
  return ASHFOX_LOAD_THREE_TRANSCODER().map((file) => ({
    target: 'three' as const,
    fileName: file.fileName,
    content: file.content,
  }));
};

/** Generate deterministic runtime SDK files for the selected engine targets, including workspace hook schemas and Three.js KTX2 transcoder assets. */
export const generateBundleRuntimeSdk = (
  catalog: Catalog,
  targets: readonly SdkTarget[],
  hookSchemas: readonly HookSchemaDecl[],
): readonly BundleSdkFile[] => {
  const orderedTargets = normalizeSdkTargets(targets);
  if (orderedTargets.length === 0) return [];
  const assetIds = catalog.assets
    .filter((entry) => entry.kind !== 'pack')
    .map((entry) => entry.id)
    .sort(compareText);
  const files: BundleSdkFile[] = orderedTargets.flatMap((target) =>
    generateRuntimeSdk(target, assetIds, hookSchemas.length > 0 ? { hookSchemas } : undefined),
  );
  if (orderedTargets.includes('three'))
    files.push(...threeTranscoderFiles(), {
      target: 'three',
      fileName: 'ashfox-voxel.wasm',
      content: loadVoxelModule(),
    });
  return files;
};
