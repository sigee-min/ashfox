import {
  buildStdPackageEntry,
  computePackageInterfaceHash,
  computeWorkspaceHash,
  projectLocalWorkspaceLock,
  readDirectoryWorkspace,
  sliceWorkspace,
  virtualLibrarySpecifierFromPath,
  workspaceFailures,
  type AuthoredAssetWorkspace,
  type DirectoryFile,
  type DirectoryWorkspace,
  type Sha256Digest,
} from '@ashfox/engine-core';
import { compareText } from '@ashfox/internal-contracts';
import { checkSnapshot } from '../bundle/compile';
import type { Snapshot } from '../bundle/contract';
import { failureFromDiagnostics } from '../bundle/failure';
import { digest, json } from '../shared/digest';
import { cacheJson } from './cacheSchema';
import { readCacheJson, writeCacheJson, type DiskCacheContext } from './diskCache';
import type { PlannedEntry } from './entryPlan';
import { joinPackagePath } from './planLayout';
import { loadBundledStdLibrary, resolveStdLibraryFiles } from './stdlib';

type WorkspaceManifestPkg = AuthoredAssetWorkspace['manifest']['packages'][number];

const packageModuleFiles = (
  pkg: WorkspaceManifestPkg,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): readonly DirectoryFile[] =>
  pkg.manifest.modules
    .map((m) => filesByPath.get(joinPackagePath(pkg.root, m.path))!)
    .filter(Boolean)
    .sort((a, b) => compareText(a.path, b.path));

const packageModuleCacheKey = (
  pkg: WorkspaceManifestPkg,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  cache: DiskCacheContext,
): string => {
  const modFiles = packageModuleFiles(pkg, filesByPath);
  return `pkg-iface-${digest(json({ name: pkg.name, root: pkg.root, modules: pkg.manifest.modules, files: modFiles }))}-${cache.fingerprint}`;
};

const collectPackageWithDeps = (
  targetName: string,
  byName: ReadonlyMap<string, WorkspaceManifestPkg>,
): readonly WorkspaceManifestPkg[] => {
  const seen = new Set<string>();
  const queue = [targetName];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const pkg = byName.get(cur);
    if (!pkg) continue;
    for (const dep of pkg.manifest.dependencies) queue.push(dep.name);
  }
  return [...byName.values()].filter((p) => seen.has(p.name));
};

const collectSeedPackages = (
  targetPkg: WorkspaceManifestPkg,
  allModelPkgs: readonly WorkspaceManifestPkg[],
  byName: ReadonlyMap<string, WorkspaceManifestPkg>,
): readonly WorkspaceManifestPkg[] => {
  if (targetPkg.manifest.entries.length > 0) return [targetPkg];
  const consumers = allModelPkgs.filter(
    (p) =>
      p.manifest.entries.length > 0 &&
      collectPackageWithDeps(p.name, byName).some((dep) => dep.name === targetPkg.name),
  );
  return consumers.length > 0
    ? consumers
    : allModelPkgs.filter((p) => p.manifest.entries.length > 0);
};

const resolveProbeFilesAndStd = (
  rawPkgs: readonly WorkspaceManifestPkg[],
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): { readonly files: readonly DirectoryFile[]; readonly pkgs: readonly WorkspaceManifestPkg[] } => {
  const paths = new Set(
    rawPkgs.flatMap((p) =>
      [...p.manifest.entries, ...p.manifest.modules].map((e) => joinPackagePath(p.root, e.path)),
    ),
  );
  const baseFiles = [...paths].sort(compareText).map((p) => filesByPath.get(p)!);
  const effectiveStd = new Map(loadBundledStdLibrary());
  for (const [filePath, file] of filesByPath) {
    const spec = virtualLibrarySpecifierFromPath(filePath);
    if (spec) effectiveStd.set(spec, file.source);
  }
  const files = resolveStdLibraryFiles(baseFiles, effectiveStd);
  const stdPkg = rawPkgs.some((p) => p.name === 'std')
    ? null
    : buildStdPackageEntry(files.map((f) => f.path));
  return { files, pkgs: stdPkg ? [...rawPkgs, stdPkg] : [...rawPkgs] };
};

const probePackageInterfaceHash = (
  targetPkg: WorkspaceManifestPkg,
  allModelPkgs: readonly WorkspaceManifestPkg[],
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): Sha256Digest => {
  const byName = new Map(allModelPkgs.map((p) => [p.name, p]));
  const seeds = collectSeedPackages(targetPkg, allModelPkgs, byName);
  const seedNames = new Set(seeds.map((p) => p.name));
  const closureMap = new Map<string, WorkspaceManifestPkg>();
  for (const seed of seeds) {
    for (const pkg of collectPackageWithDeps(seed.name, byName)) closureMap.set(pkg.name, pkg);
  }
  if (!closureMap.has(targetPkg.name)) closureMap.set(targetPkg.name, targetPkg);
  const rawPkgs = [...closureMap.values()].map((p) =>
    seedNames.has(p.name) ? p : { ...p, manifest: { ...p.manifest, entries: [] } },
  );
  const { files, pkgs } = resolveProbeFilesAndStd(rawPkgs, filesByPath);
  const subConfig = sliceWorkspace({
    config,
    keepEntryPaths: new Set(
      pkgs.flatMap((p) => p.manifest.entries.map((e) => joinPackagePath(p.root, e.path))),
    ),
    keepModulePaths: new Set(files.map((f) => f.path)),
    packagesOverride: pkgs,
    appendStd: false,
  }).configJson;
  const snap: Snapshot = {
    input: '.ashfoxworkspace',
    root: '',
    configuration: subConfig,
    config: readDirectoryWorkspace(subConfig),
    files,
    hash: '',
  };
  const checked = checkSnapshot(snap);
  const modelProd = checked.products.find((p) => p.kind === 'model');
  if (!modelProd || modelProd.kind !== 'model') {
    throw new Error(`Missing model workspace lock for ${targetPkg.name}`);
  }
  const locked = modelProd.workspace.lock.packages.find((p) => p.name === targetPkg.name);
  if (!locked) throw new Error(`Missing locked package ${targetPkg.name}`);
  return locked.interfaceHash;
};

export const collectExactModelPackageInterfaces = (
  modelEntries: readonly PlannedEntry[],
  config: DirectoryWorkspace,
  pkgInterfacesByEntry: ReadonlyMap<
    string,
    readonly { readonly name: string; readonly interfaceHash: string }[]
  >,
  cache: DiskCacheContext,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
): ReadonlyMap<string, Sha256Digest> => {
  const result = new Map<string, Sha256Digest>();
  const modelReachable = new Set(modelEntries.flatMap((e) => e.closurePaths));
  for (const entry of modelEntries) {
    const closureSet = new Set(entry.closurePaths);
    const fullPkgs = config.packages.filter((p) =>
      p.manifest.modules
        .filter((m) => modelReachable.has(joinPackagePath(p.root, m.path)))
        .every((m) => closureSet.has(joinPackagePath(p.root, m.path))),
    );
    const list = pkgInterfacesByEntry.get(
      JSON.stringify([entry.entry.packageName, entry.entry.entryName]),
    );
    if (!list) continue;
    for (const pkg of fullPkgs) {
      const hit = list.find((item) => item.name === pkg.name);
      if (!hit) continue;
      const hash = hit.interfaceHash as Sha256Digest;
      result.set(pkg.name, hash);
      if (pkg.manifest.modules.length > 0) {
        const filteredPkg: WorkspaceManifestPkg = {
          ...pkg,
          manifest: {
            ...pkg.manifest,
            modules: pkg.manifest.modules.filter((m) =>
              modelReachable.has(joinPackagePath(pkg.root, m.path)),
            ),
          },
        };
        writeCacheJson(cache, packageModuleCacheKey(filteredPkg, filesByPath, cache), {
          interfaceHash: hash,
        });
      }
    }
  }
  return result;
};

const resolvePackageInterfaceHash = (
  pkg: WorkspaceManifestPkg,
  allModelPkgs: readonly WorkspaceManifestPkg[],
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  knownInterfaces: ReadonlyMap<string, Sha256Digest>,
  cache: DiskCacheContext,
): Sha256Digest => {
  if (pkg.manifest.modules.length === 0) return computePackageInterfaceHash(pkg, []);
  const known = knownInterfaces.get(pkg.name);
  if (known) return known;
  const key = packageModuleCacheKey(pkg, filesByPath, cache);
  const cached = readCacheJson(cache, key, cacheJson.packageInterface);
  if (cached) return cached.interfaceHash;
  const probed = probePackageInterfaceHash(pkg, allModelPkgs, config, filesByPath);
  writeCacheJson(cache, key, { interfaceHash: probed });
  return probed;
};

const resolvePackageInterfaceHashes = (
  modelPkgs: readonly WorkspaceManifestPkg[],
  config: DirectoryWorkspace,
  filesByPath: ReadonlyMap<string, DirectoryFile>,
  knownInterfaces: ReadonlyMap<string, Sha256Digest>,
  cache: DiskCacheContext,
): ReadonlyMap<string, Sha256Digest> =>
  new Map(
    modelPkgs.map((pkg) => [
      pkg.name,
      resolvePackageInterfaceHash(pkg, modelPkgs, config, filesByPath, knownInterfaces, cache),
    ]),
  );

export const computeModelWorkspaceHash = (
  config: DirectoryWorkspace,
  snapshotFiles: readonly DirectoryFile[],
  modelEntries: readonly PlannedEntry[],
  knownInterfaces: ReadonlyMap<string, Sha256Digest>,
  cache: DiskCacheContext,
): Sha256Digest => {
  const modelPaths = new Set(modelEntries.map((e) => e.sourcePath));
  const modelReachable = new Set(modelEntries.flatMap((e) => e.closurePaths));
  const filesByPath = new Map(snapshotFiles.map((f) => [f.path, f]));
  const { packages: modelPkgs, manifest } = sliceWorkspace({
    config,
    keepEntryPaths: modelPaths,
    keepModulePaths: modelReachable,
  });
  const modelFiles = snapshotFiles
    .filter((f) => modelReachable.has(f.path))
    .sort((a, b) => compareText(a.path, b.path));
  const mwhKey = `mwh-${digest(
    json({
      modelPkgs,
      files: modelFiles.map((f) => [f.path, digest(f.source)]),
      known: [...knownInterfaces.entries()].sort((a, b) => compareText(a[0], b[0])),
    }),
  )}-${cache.fingerprint}`;
  const cached = readCacheJson(cache, mwhKey, cacheJson.modelWorkspace);
  if (cached) return cached.hash;
  const interfaces = resolvePackageInterfaceHashes(
    modelPkgs,
    config,
    filesByPath,
    knownInterfaces,
    cache,
  );
  const lock = projectLocalWorkspaceLock(manifest, filesByPath, interfaces);
  if (!lock.ok) throw failureFromDiagnostics(workspaceFailures(lock.diagnostics));
  const hash = computeWorkspaceHash({ files: modelFiles, manifest, lock: lock.value });
  writeCacheJson(cache, mwhKey, { hash });
  return hash;
};
