import {
  readWorldManifest,
  worldChunkFile,
  worldNpcFile,
  type WorldManifestWire,
} from '@ashfox/engine-core';
import { decodeUtf8, encodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact, type AssetMetadata } from '../contract';
import type {
  DeliveryArtifacts,
  DeliveryTarget,
  ProductByKind,
  ProductDeliveryStrategy,
} from './contract';

const worldManifestPath = (name: string): string => `${name}.world.json`;

const chunkArtifactPaths = (chunk: WorldManifestWire['chunks'][number]): string[] => {
  const paths = (['glb', 'height', 'nav', 'meta'] as const).map((kind) =>
    worldChunkFile(chunk.cx, chunk.cz, kind),
  );
  if ('subBinPath' in chunk) {
    const subPath = worldChunkFile(chunk.cx, chunk.cz, 'sub');
    if (chunk.subBinPath !== subPath) throw new Error('Invalid world subsurface path');
    paths.push(subPath);
  }
  return paths;
};

const npcArtifactPaths = (manifest: WorldManifestWire): string[] => {
  const state = 'worldState' in manifest ? manifest.worldState : undefined;
  if (!isClosedContractRecord(state) || !isClosedContractRecord(state.life)) return [];
  // readWorldManifest has already checked the complete, sorted archetype list.
  const archetypes = state.life.archetypes;
  if (!Array.isArray(archetypes)) throw new Error('Invalid world archetypes');
  return archetypes.flatMap((id: unknown) => {
    if (typeof id !== 'string') throw new Error('Invalid world archetype');
    return (['glb', 'bat', 'batMeta'] as const).map((kind) => worldNpcFile(id, kind));
  });
};

/** The delivered world manifest owns the shared texture and declared sidecar inventory. */
export const hasWorldArtifacts = (
  metadata: AssetMetadata,
  name: string,
  files: ReadonlyMap<string, Uint8Array>,
): boolean => {
  const manifestPath = worldManifestPath(name);
  const bytes = files.get(manifestPath);
  if (!bytes || !('chunkCount' in metadata)) return false;
  const manifest = readWorldManifest(JSON.parse(decodeUtf8(bytes)));
  if (
    manifest.size !== metadata.size ||
    manifest.chunkSize !== metadata.chunkSize ||
    manifest.chunksPerAxis ** 2 !== metadata.chunkCount ||
    manifest.chunks.length !== metadata.chunkCount ||
    !manifest.horizonFile ||
    !manifest.textureFiles?.length
  )
    return false;
  const required = [
    manifestPath,
    manifest.horizonFile,
    ...manifest.textureFiles,
    ...(manifest.canopyFile ? [manifest.canopyFile] : []),
    ...manifest.chunks.flatMap(chunkArtifactPaths),
    ...npcArtifactPaths(manifest),
  ];
  return (
    required.length === files.size &&
    new Set(required).size === required.length &&
    required.every((path) => files.has(path))
  );
};

// Terrain worker output: the coordinator joins required NPC sidecars before caching or publishing.
const compileWorldArtifacts = (
  target: DeliveryTarget,
  product: ProductByKind['world'],
): DeliveryArtifacts => {
  if (target.format !== 'glb') throw new BuildFailure('export.format', target.name);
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
