import { visitWorldChunkArtifacts, type DirectoryProduct } from '@ashfox/engine-core/exports/world';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../contract';
import type { DeliveryArtifacts, DeliveryTarget, ProductDeliveryStrategy } from './contract';
import { worldManifestPath } from './worldArtifacts';

type WorldCompiledProduct = Extract<DirectoryProduct, { readonly kind: 'world' }>;

// Terrain worker output: the coordinator joins required NPC, structure, and interior sidecars before caching or publishing.
const compileWorldArtifacts = (
  target: DeliveryTarget<'world'>,
  product: WorldCompiledProduct,
): DeliveryArtifacts => {
  const { bundle } = product;
  const files: Artifact[] = [
    { path: worldManifestPath(target.name), bytes: encodeUtf8(bundle.manifestJson) },
    { path: bundle.horizonGlbPath, bytes: bundle.horizonGlbBytes },
    ...bundle.textures.map((t) => ({ path: t.path, bytes: t.bytes })),
  ];
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.push({ path: bundle.canopyGlbPath, bytes: bundle.canopyGlbBytes });
  }
  for (const chunk of bundle.chunks) {
    visitWorldChunkArtifacts(
      chunk,
      (path, bytes) => files.push({ path, bytes }),
      (path, json) => files.push({ path, bytes: encodeUtf8(json) }),
    );
  }
  return { files };
};

export const worldDeliveryStrategy: ProductDeliveryStrategy<WorldCompiledProduct> = {
  kind: 'world',
  assertGate: (targetName, product) => {
    if (!product.audit.passed) {
      const failed = product.audit.hardGates
        .filter((g) => !g.passed)
        .map((g) => g.message)
        .join(' ');
      throw new BuildFailure('quality.gate', `World "${targetName}" failed audit: ${failed}`, 3);
    }
  },
  compileArtifacts: compileWorldArtifacts,
  buildMetadata: (product) => ({
    size: product.world.heightfield.size,
    chunkSize: product.world.heightfield.chunkSize,
    chunkCount: product.bundle.chunks.length,
    seaLevel: product.world.heightfield.seaLevel,
    settlementCount: product.world.settlements.length,
    roadCount: product.world.roads.length,
    riverCount: product.world.rivers.length,
    scatterCount: product.world.scatters.length,
  }),
};
