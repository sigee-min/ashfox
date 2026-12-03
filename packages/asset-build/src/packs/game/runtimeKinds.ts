import { decodeUtf8 } from '@ashfox/internal-contracts';
import { BuildFailure, type CatalogAsset } from '../../bundle/contract';
import type { IndexedCatalogAssetFiles } from '../sourceIndex';
import type { RuntimeAsset } from './contract';

type AddPackFile = (name: string, bytes: Uint8Array) => string;
type VfxDetail = Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'>;
type WorldDetail = Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'>;

export const readArtifactBytes = (
  artifactMap: ReadonlyMap<string, Uint8Array>,
  path: string,
): Uint8Array => {
  const bytes = artifactMap.get(path);
  if (!bytes) throw new BuildFailure('pack.source', path);
  return bytes;
};

export const readGlbRequiredExtensions = (data: Uint8Array): readonly string[] => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const gltf = JSON.parse(decodeUtf8(data.subarray(20, 20 + view.getUint32(12, true)))) as {
    extensionsRequired?: string[];
  };
  return gltf.extensionsRequired ?? [];
};

/**
 * VFX entries carry the compiled spec's loop mode and duration, so runtimes retire `once`
 * effects at their end and keep `loop` effects alive. The `.vfx.json` is the single authority.
 */
export const compileVfxGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: AddPackFile,
): VfxDetail => {
  const { glbPath, vfxSpecPath } = sourceFiles;
  if (!glbPath || !vfxSpecPath) {
    throw new BuildFailure('pack.source', `${source.id}: expected VFX GLB and .vfx.json spec`);
  }
  const glb = readArtifactBytes(artifactMap, glbPath);
  const specBytes = readArtifactBytes(artifactMap, vfxSpecPath);
  const spec = JSON.parse(decodeUtf8(specBytes)) as { loop?: unknown; durationSeconds?: unknown };
  const { loop, durationSeconds } = spec;
  if ((loop !== 'once' && loop !== 'loop') || typeof durationSeconds !== 'number') {
    throw new BuildFailure('pack.source', `${source.id}: VFX spec lacks loop or durationSeconds`);
  }
  return {
    id: bindingId,
    kind: 'vfx',
    model: add(`${source.id}.glb`, glb),
    vfxSpec: add(`${source.id}.vfx.json`, specBytes),
    coordinateSystem: 'gltf2',
    requiredExtensions: readGlbRequiredExtensions(glb),
    loop,
    durationSeconds,
  };
};

/** World entries ship the `.world.json` and every sidecar at its delivered relative path. */
export const compileWorldGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  add: AddPackFile,
): WorldDetail => {
  const metaPath = sourceFiles.worldMetaPath;
  const metadata = source.metadata;
  if (!metaPath || !('chunkCount' in metadata)) {
    throw new BuildFailure('pack.source', `${source.id}: expected .world.json world metadata`);
  }
  const prefix = `assets/${source.id}/`;
  let meta: string | undefined;
  for (const file of source.files) {
    if (!file.path.startsWith(prefix)) throw new BuildFailure('pack.source', file.path);
    const packed = add(file.path.slice(prefix.length), readArtifactBytes(artifactMap, file.path));
    if (file.path === metaPath) meta = packed;
  }
  return {
    id: bindingId,
    kind: 'world',
    meta: meta!,
    coordinateSystem: 'gltf2',
    size: metadata.size,
    chunkSize: metadata.chunkSize,
    chunkCount: metadata.chunkCount,
  };
};
