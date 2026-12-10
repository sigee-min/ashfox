import { worldNpcFile, type WorldNpcFileKind } from '@ashfox/engine-core';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../contract';
import type {
  DeliveryArtifacts,
  DeliveryCompileContext,
  DeliveryTarget,
  ProductByKind,
  ProductDeliveryStrategy,
} from './contract';

const NPC_FILE_KINDS: readonly WorldNpcFileKind[] = ['glb', 'bat', 'batMeta'];

/** Every archetype the residents reference ships its GLB and BAT sidecars, or the target fails. */
const collectWorldNpcArtifacts = (
  product: ProductByKind['world'],
  context: DeliveryCompileContext,
): readonly Artifact[] => {
  const byPath = new Map((context.worldNpcs ?? []).map((f) => [f.path, f]));
  return (product.world.worldState.life?.archetypes ?? []).flatMap((archetype) =>
    NPC_FILE_KINDS.map((kind) => {
      const file = byPath.get(worldNpcFile(archetype, kind));
      if (!file) throw new BuildFailure('export.world-npc', worldNpcFile(archetype, kind));
      return file;
    }),
  );
};

const compileWorldArtifacts = (
  target: DeliveryTarget,
  product: ProductByKind['world'],
  context: DeliveryCompileContext,
): DeliveryArtifacts => {
  if (target.format !== 'glb') throw new BuildFailure('export.format', target.name);
  const { bundle } = product;
  const files: Artifact[] = [
    { path: `${target.name}.world.json`, bytes: encodeUtf8(bundle.manifestJson) },
    { path: bundle.horizonGlbPath, bytes: bundle.horizonGlbBytes },
    ...bundle.textures.map((t) => ({ path: t.path, bytes: t.bytes })),
  ];
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.push({ path: bundle.canopyGlbPath, bytes: bundle.canopyGlbBytes });
  }
  for (const chunk of bundle.chunks) {
    files.push(
      { path: chunk.glbPath, bytes: chunk.glbBytes },
      { path: chunk.heightBinPath, bytes: chunk.heightBinBytes },
      { path: chunk.navBinPath, bytes: chunk.navBinBytes },
      { path: chunk.metaPath, bytes: encodeUtf8(chunk.metaJson) },
    );
    if (chunk.subBinPath && chunk.subBinBytes) {
      files.push({ path: chunk.subBinPath, bytes: chunk.subBinBytes });
    }
  }
  files.push(...collectWorldNpcArtifacts(product, context));
  return { files };
};

export const worldDeliveryStrategy: ProductDeliveryStrategy<ProductByKind['world']> = {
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
