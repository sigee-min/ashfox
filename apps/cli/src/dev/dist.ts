import type { CompiledBundle } from '@ashfox/asset-build';

type CatalogAsset = CompiledBundle['catalog']['assets'][number];

const findExactOrSuffix = (rels: readonly string[], exact: string, suffix: string) =>
  rels.find((rel) => rel === exact) ?? rels.find((rel) => rel.endsWith(suffix));

const selectPrimaryRelPath = (asset: CatalogAsset, rels: readonly string[]): string | undefined => {
  switch (asset.kind) {
    case 'pack':
      return rels.includes('game-assets/manifest.json') ? 'manifest.json' : undefined;
    case 'world':
      return findExactOrSuffix(rels, `${asset.id}.world.json`, '.world.json');
    case 'model':
      return (
        findExactOrSuffix(rels, `${asset.id}.glb`, '.glb') ??
        rels.find((rel) => rel.endsWith('.geo.json')) ??
        rels.find((rel) => /^assets\/[^/]+\/models\/block\/.+\.json$/.test(rel))
      );
    case 'structure':
      return (
        findExactOrSuffix(rels, `${asset.id}.glb`, '.glb') ??
        findExactOrSuffix(rels, `${asset.id}.nbt`, '.nbt')
      );
    case 'sprite':
      return findExactOrSuffix(rels, `${asset.id}.png`, '.png');
    case 'vfx':
      return findExactOrSuffix(rels, `${asset.id}.glb`, '.glb');
    case 'sound':
      return rels.find((rel) => rel.endsWith('.wav'));
  }
};

/** Maps a compiled bundle onto the `/dist/` file table and each catalog asset's primary hot-reload URL. */
export const collectDistFiles = (
  bundle: CompiledBundle,
): {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly urls: ReadonlyMap<string, string>;
} => {
  const files = new Map<string, Uint8Array>();
  const urls = new Map<string, string>();
  const artifactMap = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
  for (const asset of bundle.catalog.assets) {
    const normalized = asset.directory.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    const mount = normalized.startsWith('dist/') ? normalized.slice('dist/'.length) : asset.id;
    const prefix = `assets/${asset.id}/`;
    const mountedRels: string[] = [];
    for (const file of asset.files) {
      const bytes = artifactMap.get(file.path);
      if (!bytes) continue;
      const rel = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path;
      files.set(`${mount}/${rel}`, bytes);
      mountedRels.push(rel);
      if (rel.startsWith('game-assets/')) {
        files.set(`${mount}/${rel.slice('game-assets/'.length)}`, bytes);
      }
    }
    const primaryRel = selectPrimaryRelPath(asset, mountedRels);
    if (primaryRel) urls.set(asset.id, `/dist/${mount}/${primaryRel}`);
  }
  const catalogBytes = artifactMap.get('catalog.json');
  if (catalogBytes) files.set('catalog.json', catalogBytes);
  for (const sdkFile of bundle.sdk ?? []) {
    files.set(
      `sdk/${sdkFile.fileName}`,
      typeof sdkFile.content === 'string'
        ? Buffer.from(sdkFile.content, 'utf8')
        : Buffer.from(sdkFile.content),
    );
  }
  return { files, urls };
};

/** Resolves the hot-reload event URL for a selected entry's export ids, falling back to `/api/state`. */
export const resolveHotReloadUrl = (
  urls: ReadonlyMap<string, string>,
  selectedAssetIds: readonly string[],
): string =>
  selectedAssetIds.map((id) => urls.get(id)).find((url) => url !== undefined) ?? '/api/state';
