import type { CompiledBundle } from '@ashfox/asset-build';

const mountNameForCatalogAsset = (directory: string, id: string): string => {
  const normalized = directory.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (normalized === 'dist') return id;
  if (normalized.startsWith('dist/')) return normalized.slice('dist/'.length);
  return id;
};

const addAssetDistFiles = (
  asset: CompiledBundle['catalog']['assets'][number],
  artifactMap: ReadonlyMap<string, Uint8Array>,
  files: Map<string, Uint8Array>,
): { readonly packUrl?: string; readonly exportUrl?: string } => {
  const mount = mountNameForCatalogAsset(asset.directory, asset.id);
  const prefix = `assets/${asset.id}/`;
  let packUrl: string | undefined;
  let exportUrl: string | undefined;
  for (const file of asset.files) {
    const bytes = artifactMap.get(file.path);
    if (!bytes) continue;
    const rel = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path;
    files.set(`${mount}/${rel}`, bytes);
    if (rel.startsWith('game-assets/')) {
      const shortRel = rel.slice('game-assets/'.length);
      files.set(`${mount}/${shortRel}`, bytes);
      if (shortRel === 'assets.json' && !packUrl) packUrl = `/dist/${mount}/${shortRel}`;
    } else if (!exportUrl && asset.kind !== 'pack') {
      exportUrl = `/dist/${mount}/${rel}`;
    }
  }
  return { ...(packUrl ? { packUrl } : {}), ...(exportUrl ? { exportUrl } : {}) };
};

/** Maps a compiled bundle onto the `/dist/` file table and each catalog asset's hot-reload URL. */
export const collectDistFiles = (
  bundle: CompiledBundle,
): {
  readonly files: ReadonlyMap<string, Uint8Array>;
  /** Catalog asset id -> its own `/dist/` URL (export file, or a pack's assets.json). */
  readonly urls: ReadonlyMap<string, string>;
} => {
  const files = new Map<string, Uint8Array>();
  const urls = new Map<string, string>();
  const artifactMap = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
  for (const asset of bundle.catalog.assets) {
    const found = addAssetDistFiles(asset, artifactMap, files);
    const url = found.packUrl ?? found.exportUrl;
    if (url) urls.set(asset.id, url);
  }
  const catalogBytes = artifactMap.get('catalog.json');
  if (catalogBytes) files.set('catalog.json', catalogBytes);
  for (const binding of bundle.bindings ?? []) {
    files.set(`bindings/${binding.fileName}`, Buffer.from(binding.content, 'utf8'));
  }
  for (const sdkFile of bundle.sdk ?? []) {
    files.set(`sdk/${sdkFile.fileName}`, Buffer.from(sdkFile.content, 'utf8'));
  }
  return { files, urls };
};
