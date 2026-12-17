import type { CompiledBundle } from '@ashfox/asset-build';

type CatalogAsset = CompiledBundle['catalog']['assets'][number];

const HOT_RELOAD_FALLBACK_URL = '/api/state';

const mountNameForCatalogAsset = (directory: string, id: string): string => {
  const normalized = directory.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (normalized === 'dist') return id;
  if (normalized.startsWith('dist/')) return normalized.slice('dist/'.length);
  return id;
};

const findExactOrSuffix = (
  rels: readonly string[],
  exact: string,
  suffix: string,
): string | undefined =>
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

const addAssetDistFiles = (
  asset: CatalogAsset,
  artifactMap: ReadonlyMap<string, Uint8Array>,
  files: Map<string, Uint8Array>,
): string | undefined => {
  const mount = mountNameForCatalogAsset(asset.directory, asset.id);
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
  return primaryRel ? `/dist/${mount}/${primaryRel}` : undefined;
};

/** Maps a compiled bundle onto the `/dist/` file table and each catalog asset's primary hot-reload URL. */
export const collectDistFiles = (
  bundle: CompiledBundle,
): {
  readonly files: ReadonlyMap<string, Uint8Array>;
  /** Catalog asset id -> its primary `/dist/` URL (export artifact, or a game pack's manifest.json). */
  readonly urls: ReadonlyMap<string, string>;
} => {
  const files = new Map<string, Uint8Array>();
  const urls = new Map<string, string>();
  const artifactMap = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
  for (const asset of bundle.catalog.assets) {
    const url = addAssetDistFiles(asset, artifactMap, files);
    if (url) urls.set(asset.id, url);
  }
  const catalogBytes = artifactMap.get('catalog.json');
  if (catalogBytes) files.set('catalog.json', catalogBytes);
  for (const sdkFile of bundle.sdk ?? []) {
    files.set(`sdk/${sdkFile.fileName}`, Buffer.from(sdkFile.content, 'utf8'));
  }
  return { files, urls };
};

/** Resolves the hot-reload event URL for a selected entry's export ids, falling back to `/api/state`. */
export const resolveHotReloadUrl = (
  urls: ReadonlyMap<string, string>,
  selectedAssetIds: readonly string[],
): string =>
  selectedAssetIds.map((id) => urls.get(id)).find((url) => url !== undefined) ??
  HOT_RELOAD_FALLBACK_URL;
