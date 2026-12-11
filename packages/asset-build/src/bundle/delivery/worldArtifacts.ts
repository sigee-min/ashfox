import {
  readWorldManifest,
  worldChunkFile,
  worldNpcFile,
  type WorldManifestWire,
} from '@ashfox/engine-core/exports/nonWorld';
import { decodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';
import type { MetadataByKind } from '../contract';

export const worldManifestPath = (name: string): string => `${name}.world.json`;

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
  metadata: MetadataByKind['world'],
  name: string,
  files: ReadonlyMap<string, Uint8Array>,
): boolean => {
  const manifestPath = worldManifestPath(name);
  const bytes = files.get(manifestPath);
  if (!bytes) return false;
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
