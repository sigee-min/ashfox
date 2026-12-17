import { compareText } from '@ashfox/internal-contracts';
import type { Artifact, CatalogAsset, MetadataByKind, Snapshot } from '../bundle/contract';
import type { WorldAmbienceAdapter } from '../packs/game/contract';
import { digest } from '../shared/digest';
import type { DiskCacheContext } from './diskCache';
import type { PlannedEntry, WorkspaceExecutionPlan } from './entryPlan';
import { entrySelectorKey } from './planLayout';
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
        manifest: 'manifest.json',
        archive: pack.archive ? `${pack.name}.zip` : null,
      };

const indexWorldExports = (plan: WorkspaceExecutionPlan): ReadonlyMap<string, PlannedEntry> => {
  const entries = new Map(
    plan.entries
      .filter(({ kind }) => kind === 'world')
      .map((world) => [entrySelectorKey(world.entry), world]),
  );
  const exports = new Map<string, PlannedEntry>();
  for (const target of plan.config.exports) {
    const world = entries.get(entrySelectorKey(target.entry));
    if (world) exports.set(target.name, world);
  }
  return exports;
};

export const compileNodePacks = async (
  snapshot: Snapshot,
  plan: WorkspaceExecutionPlan,
  assets: CatalogAsset[],
  artifacts: Artifact[],
  hashesByPath: Map<string, string>,
  cache: DiskCacheContext,
  signal?: AbortSignal,
  worldAmbience?: WorldAmbienceAdapter,
): Promise<boolean> => {
  const hasVorbis = requiresVorbisEncoder(snapshot);
  const getEncoder = createLazyVorbisGetter(signal);
  const worldsByExport = indexWorldExports(plan);
  for (const pack of [...(plan.config.packs ?? [])].sort((a, b) => compareText(a.name, b.name))) {
    const packFiles = await compileNodePackWithCache(
      pack,
      assets,
      artifacts,
      plan.config.exports,
      cache,
      getEncoder,
      hasVorbis,
      worldsByExport,
      worldAmbience,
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
