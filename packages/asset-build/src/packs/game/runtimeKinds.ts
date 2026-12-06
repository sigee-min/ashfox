import { readGlbRequiredExtensions } from '@ashfox/engine-core';
import { BuildFailure, type CatalogAsset } from '../../bundle/contract';
import { readCatalogVfxSpec } from '../runtimeProjector';
import type { IndexedCatalogAssetFiles } from '../sourceIndex';
import type { RuntimeAsset } from './contract';

type AddPackFile = (name: string, bytes: Uint8Array) => string;
type VfxDetail = Omit<Extract<RuntimeAsset, { kind: 'vfx' }>, 'files'>;
type WorldDetail = Omit<Extract<RuntimeAsset, { kind: 'world' }>, 'files'>;

/**
 * VFX entries carry the compiled spec's loop mode and duration, so runtimes retire `once`
 * effects at their end and keep `loop` effects alive. The `.vfx.json` is the single authority.
 */
export const compileVfxGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array,
  add: AddPackFile,
): VfxDetail => {
  const { glbPath, vfxSpecPath } = sourceFiles;
  if (!glbPath || !vfxSpecPath) {
    throw new BuildFailure('pack.source', `${source.id}: expected VFX GLB and .vfx.json spec`);
  }
  const glb = readBytes(glbPath);
  const specBytes = readBytes(vfxSpecPath);
  const spec = readCatalogVfxSpec(source.id, vfxSpecPath, readBytes);
  if (!spec) throw new BuildFailure('pack.source', `${source.id}: expected .vfx.json spec`);
  return {
    id: bindingId,
    kind: 'vfx',
    model: add(`${source.id}.glb`, glb),
    vfxSpec: add(`${source.id}.vfx.json`, specBytes),
    coordinateSystem: 'gltf2',
    requiredExtensions: readGlbRequiredExtensions(glb),
    loop: spec.loop,
    durationSeconds: spec.durationSeconds,
  };
};

/** World entries ship the `.world.json` and every sidecar at its delivered relative path. */
export const compileWorldGameAsset = (
  bindingId: string,
  source: CatalogAsset,
  sourceFiles: IndexedCatalogAssetFiles,
  readBytes: (path: string) => Uint8Array,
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
    const packed = add(file.path.slice(prefix.length), readBytes(file.path));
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
