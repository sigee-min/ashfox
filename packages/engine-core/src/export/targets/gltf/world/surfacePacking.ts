import type { WorldProduct } from '../../../../compiler/world/contract';
import { resolveSettings, type AshfoxSettingsOverride } from '../../../../settings';
import type { CompiledGltf } from '../build';
import { sourceTable, buildSurfaceRegistry } from './surfaceRegistry';
import { channelsOf, sourceIndex, applySurfaceRegistry } from './registryPacking';

/** All chunk workers contribute source slots before any vertex streams are compressed. */
export const packWorldSurfaces = (
  product: WorldProduct,
  chunks: readonly { readonly draft: CompiledGltf }[],
  settings?: AshfoxSettingsOverride,
) => {
  const channels = chunks.flatMap((chunk) => channelsOf(chunk.draft));
  const slots = new Set<number>();
  const draftSpec = sourceTable(product).draftSpec;
  for (const channel of channels) {
    for (let i = 0; i < channel.count * 2; i += 2) slots.add(sourceIndex(channel, i, draftSpec));
  }
  const registry = buildSurfaceRegistry(
    product,
    [...slots].map((slot) => sourceTable(product).id(slot)),
    resolveSettings(settings).blocks.tilePx,
  );
  applySurfaceRegistry(chunks, registry, channels);
  return registry;
};
