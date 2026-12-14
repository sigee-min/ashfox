import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import { prepareWorldChunk, type WorldChunkDraft } from '@ashfox/engine-core/exports/world';
import { unpackWorldFromBuffer, type WorldSharedLayout } from './worldShared';

export interface BuildWorldChunkInput {
  readonly kind: 'build-world-chunk';
  readonly worldKey: string;
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly layout: WorldSharedLayout;
  readonly coordinates: readonly (readonly [cx: number, cz: number])[];
  readonly settings?: AshfoxSettingsOverride;
}

export interface BuildWorldChunkOutput {
  readonly kind: 'build-world-chunk';
  readonly chunks: readonly WorldChunkDraft[];
}

/** Compiles the assigned chunks against one zero-copy world view. */
export const runBuildWorldChunkTask = (task: BuildWorldChunkInput): BuildWorldChunkOutput => {
  const product = unpackWorldFromBuffer(task.worldKey, task.buffer, task.layout);
  return {
    kind: 'build-world-chunk',
    chunks: task.coordinates.map(([cx, cz]) => prepareWorldChunk(product, cx, cz, task.settings)),
  };
};
