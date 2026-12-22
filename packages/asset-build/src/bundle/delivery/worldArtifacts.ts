import {
  readWorldManifest,
  worldChunkFile,
  worldNpcFile,
  worldModelBindings,
  worldModelFiles,
  type WorldManifestWire,
} from '@ashfox/engine-core/exports/nonWorld';
import {
  WORLD_TERRAIN_ARRAYS_FILE,
  validateTerrainArraysDescriptor,
} from '../../../../library/sdk/spec/worldDelivery';
import { decodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';
import type { MetadataByKind } from '../contract';
import { terrainArraysGenerationOf } from '../receipt';

export const worldManifestPath = (name: string): string => `${name}.world.json`;

/** Returns validated optional `terrain-arrays.json` coverage paths, or `[]` when absent. */
export const terrainArraysCoveragePaths = (
  files: ReadonlyMap<string, Uint8Array>,
): readonly string[] => {
  const raw = files.get(WORLD_TERRAIN_ARRAYS_FILE);
  if (!raw) return [];
  const desc = validateTerrainArraysDescriptor(JSON.parse(decodeUtf8(raw)));
  const expectedGen = terrainArraysGenerationOf({
    format: desc.format,
    version: desc.version,
    encoder: desc.encoder,
    profile: desc.profile,
    sourceCols: desc.sourceCols,
    sourceRows: desc.sourceRows,
    tilePx: desc.tilePx,
    layerCount: desc.layerCount,
    mipLevels: desc.mipLevels,
    layerMap: desc.layerMap,
    slots: desc.slots,
  });
  if (desc.generation !== expectedGen) {
    throw new Error(`Terrain arrays generation mismatch: ${desc.generation} !== ${expectedGen}`);
  }
  return [WORLD_TERRAIN_ARRAYS_FILE, ...desc.slots.map((s) => s.path)];
};

const chunkArtifactPaths = (chunk: WorldManifestWire['chunks'][number]): string[] => {
  const paths = (['glb', 'height', 'nav', 'meta'] as const).map((kind) =>
    worldChunkFile(chunk.cx, chunk.cz, kind),
  );
  if ('subBinPath' in chunk) {
    const subPath = worldChunkFile(chunk.cx, chunk.cz, 'sub');
    if (chunk.subBinPath !== subPath) throw new Error('Invalid world subsurface path');
    paths.push(subPath);
  }
  if ('giBinPath' in chunk) {
    const giPath = worldChunkFile(chunk.cx, chunk.cz, 'gi');
    if (chunk.giBinPath !== giPath) throw new Error('Invalid world GI path');
    paths.push(giPath);
  }
  if ('rayBinPath' in chunk) {
    const rayPath = worldChunkFile(chunk.cx, chunk.cz, 'ray');
    if (chunk.rayBinPath !== rayPath) throw new Error('Invalid world ray path');
    paths.push(rayPath);
  }
  return paths;
};

const npcArtifactPaths = (manifest: WorldManifestWire): string[] => {
  const state = 'worldState' in manifest ? manifest.worldState : undefined;
  if (!isClosedContractRecord(state) || !isClosedContractRecord(state.life)) return [];
  return worldModelBindings(state.life).flatMap((model) =>
    worldModelFiles(model).map((kind) => worldNpcFile(model.id, kind)),
  );
};

const settlementStructureIds = (manifest: WorldManifestWire): string[] => {
  const settlements = 'settlements' in manifest ? manifest.settlements : undefined;
  if (!Array.isArray(settlements)) return [];
  const ids = new Set<string>();
  for (const s of settlements) {
    if (!isClosedContractRecord(s) || !Array.isArray(s.placements)) continue;
    for (const p of s.placements) {
      if (isClosedContractRecord(p) && typeof p.structure === 'string' && p.structure) {
        ids.add(p.structure);
      }
    }
  }
  return [...ids].sort();
};

const structureArtifactPaths = (
  manifest: WorldManifestWire,
  files: ReadonlyMap<string, Uint8Array>,
): string[] => {
  const paths: string[] = [];
  for (const id of settlementStructureIds(manifest)) {
    paths.push(`structures/${id}.glb`);
    const interior = `interiors/${id}.glb`;
    if (files.has(interior)) paths.push(interior);
  }
  return paths;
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
    ...structureArtifactPaths(manifest, files),
    ...terrainArraysCoveragePaths(files),
  ];
  return (
    required.length === files.size &&
    new Set(required).size === required.length &&
    required.every((path) => files.has(path))
  );
};
