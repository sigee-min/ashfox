import { compareText } from '@ashfox/internal-contracts';
import type { Artifact, CatalogAsset, MetadataByKind, Snapshot } from '../bundle/contract';
import { digest } from '../shared/digest';
import type { DiskCacheContext } from './diskCache';
import type { WorkspaceExecutionPlan } from './entryPlan';
import { compileNodePackWithCache, createLazyVorbisGetter } from './packCache';

const requiresVorbisEncoder = (snapshot: Snapshot): boolean =>
  Boolean(
    snapshot.config.packs?.some((pack) =>
      pack.format === 'minecraft_java'
        ? pack.sounds.length > 0
        : pack.audio === 'ogg' &&
          pack.assets.some((a) =>
            snapshot.config.exports.some((e) => e.name === a.source && e.format === 'wav'),
          ),
    ),
  );

const buildPackAssetMetadata = (
  pack: NonNullable<Snapshot['config']['packs']>[number],
): MetadataByKind['pack'] =>
  pack.format === 'minecraft_java'
    ? {
        minecraftVersion: pack.minecraftVersion,
        resourceRoot: 'resource-pack',
        archive: pack.archive ? `${pack.name}.zip` : null,
      }
    : {
        resourceRoot: 'game-assets',
        manifest: 'assets.json',
        archive: pack.archive ? `${pack.name}.zip` : null,
      };

export const compileNodePacks = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  assets: CatalogAsset[],
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
): Promise<boolean> => {
  const hasVorbis = requiresVorbisEncoder(snapshot);
  const getEncoder = createLazyVorbisGetter(signal);
  for (const pack of [...(plan.config.packs ?? [])].sort((a, b) => compareText(a.name, b.name))) {
    const packFiles = await compileNodePackWithCache(
      pack,
      assets,
      artifacts,
      plan.config.exports,
      cache,
      getEncoder,
      hasVorbis,
    );
    const records = packFiles
      .map((file) => {
        const relative = `assets/${pack.name}/${file.path}`;
        const sha256 = file.sha256 ?? digest(file.bytes);
        artifacts.push({ path: relative, bytes: file.bytes });
        hashesByPath.set(relative, sha256);
        return { path: relative, sha256, byteLength: file.bytes.length };
      })
      .sort((a, b) => compareText(a.path, b.path));
    assets.push({
      id: pack.name,
      kind: 'pack',
      directory: pack.directory,
      files: records,
      metadata: buildPackAssetMetadata(pack),
    });
  }
  return hasVorbis;
};
