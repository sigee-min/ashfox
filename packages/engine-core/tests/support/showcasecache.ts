import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { WORLD_PROP_IDS } from '../../src/project/world/propIds';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached } from './stdlibs';
import type { VfxRecipe } from '../../src/vfx/contract';
import { deepFreeze } from '../../src/immutable';
import { elaborateModelVariants } from '../../src/project/program/asset/variants';
import { fixtureKey, sharedFixture } from './fixturecache';
import { DIRECTORY_CODEC } from './directorycodec';

const repoRoot = (): string => path.resolve(__dirname, '../../../..');
const CACHE_SCHEMA_VERSION = 'v3';

export type DirectorySuccess = Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>;

let cachedCompilerHash: string | null = null;
let cachedShowcaseInput: {
  readonly cfg: string;
  readonly files: readonly DirectoryFile[];
} | null = null;
let memoryCache: Map<string, DirectorySuccess> | null = null;
const getMemoryCache = (): Map<string, DirectorySuccess> => (memoryCache ??= new Map());

const hashDirectoryTree = (dir: string, relBase: string, hash: crypto.Hash): void => {
  if (!fs.existsSync(dir)) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'dist' || entry.name === 'node_modules') continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hashDirectoryTree(full, rel, hash);
    } else if (entry.isFile() && /\.(?:[cm]?js|tsx?|ashfox)$/.test(entry.name)) {
      hash.update(rel);
      hash.update('\0');
      hash.update(fs.readFileSync(full));
      hash.update('\0');
    }
  }
};

export const getCompilerSourceHash = (): string => {
  if (cachedCompilerHash) return cachedCompilerHash;
  const hash = crypto.createHash('sha256');
  hash.update(CACHE_SCHEMA_VERSION);
  hash.update('\0');
  const root = repoRoot();
  for (const rel of [
    'packages/engine-core/src',
    'packages/audio-core/src',
    'packages/internal-contracts/src',
    'library/std',
  ]) {
    hashDirectoryTree(path.join(root, rel), rel, hash);
  }
  cachedCompilerHash = hash.digest('hex');
  return cachedCompilerHash;
};

export { loadStdLibsCached };

const walkAshfoxFiles = (rootDir: string, base: string, out: DirectoryFile[]): void => {
  const entries = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'dist' || entry.name === 'build' || entry.name === '.ashfox-cache') continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) walkAshfoxFiles(full, rel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      out.push({ path: rel, source: fs.readFileSync(full, 'utf8') });
    }
  }
};

export const loadShowcaseWorkspaceCached = (): {
  readonly cfg: string;
  readonly files: readonly DirectoryFile[];
} => {
  if (cachedShowcaseInput) return cachedShowcaseInput;
  const dir = path.join(repoRoot(), 'showcase');
  const files: DirectoryFile[] = [];
  walkAshfoxFiles(path.join(dir, 'assets'), 'assets', files);
  cachedShowcaseInput = deepFreeze({
    cfg: fs.readFileSync(path.join(dir, '.ashfoxworkspace'), 'utf8'),
    files,
  });
  return cachedShowcaseInput;
};

const computeContentDigest = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string>,
): string => {
  const hash = crypto.createHash('sha256');
  hash.update('\0cfg\0');
  hash.update(configText);
  hash.update('\0files\0');
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sortedFiles) {
    hash.update(file.path);
    hash.update('\0');
    hash.update(file.source);
    hash.update('\0');
  }
  hash.update('\0std\0');
  for (const [spec, source] of [...stdLibs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    hash.update(spec);
    hash.update('\0');
    hash.update(source);
    hash.update('\0');
  }
  return hash.digest('hex');
};

const compileDirectoryOrThrow = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string>,
): DirectorySuccess => {
  const compiled = compileDirectoryWorkspace(configText, files, stdLibs);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  if (!compiled.ok) throw new Error('Expected directory compilation to succeed');
  return compiled;
};

/** One compile per process and, under `ciTestJob.mjs`, one per CI job (`fixturecache.ts`). */
export const compileDirectoryDiskCached = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string> = loadStdLibsCached(),
): DirectorySuccess => {
  const key = fixtureKey({
    content: computeContentDigest(configText, files, stdLibs),
    compiler: getCompilerSourceHash(),
    flags: { compile: 'compileDirectoryWorkspace', settings: null },
  });
  const cache = getMemoryCache();
  const inMemory = cache.get(key);
  if (inMemory) return inMemory;
  const compiled = sharedFixture(
    key,
    () => compileDirectoryOrThrow(configText, files, stdLibs),
    DIRECTORY_CODEC,
  );
  const frozen = deepFreeze(compiled);
  cache.set(key, frozen);
  return frozen;
};

interface RawShowcasePackage {
  readonly name: string;
  readonly root: string;
  readonly manifest: {
    readonly format: string;
    readonly version: number;
    readonly dependencies?: readonly { readonly name: string }[];
    readonly entries: readonly {
      readonly name: string;
      readonly path: string;
    }[];
    readonly modules?: readonly {
      readonly subpath: string;
      readonly path: string;
    }[];
  };
}

interface RawShowcaseConfig {
  readonly packages: readonly RawShowcasePackage[];
  readonly exports?: readonly {
    readonly name: string;
    readonly entry: {
      readonly packageName: string;
      readonly entryName: string;
    };
    readonly [k: string]: unknown;
  }[];
  readonly [k: string]: unknown;
}

const joinPkgPath = (root: string, rel: string): string => {
  const clean = rel.replace(/^\.\//, '');
  return root ? `${root}/${clean}` : clean;
};

const entryProductSelectors = (
  pkg: RawShowcasePackage,
  entry: { readonly name: string; readonly path: string },
  fileByPath: ReadonlyMap<string, DirectoryFile>,
): readonly string[] => {
  const source = fileByPath.get(joinPkgPath(pkg.root, entry.path))?.source ?? '';
  if (!/\bvariant\b/.test(source)) return [`${pkg.name}:${entry.name}`];
  const variants = elaborateModelVariants(source, entry.path);
  return variants.length > 0
    ? variants.map((v) => `${pkg.name}:${v.modelId}`)
    : [`${pkg.name}:${entry.name}`];
};

/** Manifest entry owning a compiled model name, including `variant` matrix products. */
const findShowcaseEntry = (
  pkg: RawShowcasePackage,
  entryName: string,
  fileByPath: ReadonlyMap<string, DirectoryFile>,
) =>
  pkg.manifest.entries.find((e) => e.name === entryName) ??
  pkg.manifest.entries.find((e) =>
    entryProductSelectors(pkg, e, fileByPath).includes(`${pkg.name}:${entryName}`),
  );

const traceShowcaseReachable = (
  parsed: RawShowcaseConfig,
  fileByPath: ReadonlyMap<string, DirectoryFile>,
  targetsByPackage: Readonly<Record<string, readonly string[]>>,
) => {
  const pkgByName = new Map(parsed.packages.map((p) => [p.name, p]));
  const keptEntries = new Set<string>();
  const keptModules = new Set<string>();
  const visitedFiles = new Set<string>();
  const queue: string[] = [];
  const enqueue = (filePath: string): void => {
    if (!visitedFiles.has(filePath) && fileByPath.has(filePath)) {
      visitedFiles.add(filePath);
      queue.push(filePath);
    }
  };
  const expandedTargets: Record<string, readonly string[]> = { ...targetsByPackage };
  if ((targetsByPackage.worlds?.length ?? 0) > 0 && pkgByName.has('models')) {
    expandedTargets.models = [...new Set([...(targetsByPackage.models ?? []), ...WORLD_PROP_IDS])];
  }
  for (const [pkgName, entryNames] of Object.entries(expandedTargets)) {
    const pkg = pkgByName.get(pkgName);
    if (!pkg) throw new Error(`Unknown showcase package: ${pkgName}`);
    for (const entryName of entryNames) {
      const entry = findShowcaseEntry(pkg, entryName, fileByPath);
      if (!entry) throw new Error(`Unknown showcase entry ${pkgName}:${entryName}`);
      keptEntries.add(`${pkg.name}:${entry.name}`);
      enqueue(joinPkgPath(pkg.root, entry.path));
    }
  }
  while (queue.length > 0) {
    const current = queue.pop()!;
    const source = fileByPath.get(current)?.source ?? '';
    for (const match of source.matchAll(/\bimport\s+"([^"]+)"/g)) {
      const spec = match[1]!;
      if (spec.startsWith('std/')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const targetPath = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
        const owner = parsed.packages.find((p) => targetPath.startsWith(`${p.root}/`));
        if (!owner) continue;
        const mod = (owner.manifest.modules ?? []).find(
          (m) => joinPkgPath(owner.root, m.path) === targetPath,
        );
        if (mod) keptModules.add(`${owner.name}:${mod.subpath}`);
        const ent = owner.manifest.entries.find(
          (e) => joinPkgPath(owner.root, e.path) === targetPath,
        );
        if (ent) keptEntries.add(`${owner.name}:${ent.name}`);
        enqueue(targetPath);
        continue;
      }
      const slash = spec.indexOf('/');
      if (slash <= 0) continue;
      const targetPkg = pkgByName.get(spec.slice(0, slash));
      const sub = `./${spec.slice(slash + 1)}`;
      const mod = (targetPkg?.manifest.modules ?? []).find((m) => m.subpath === sub);
      if (targetPkg && mod) {
        keptModules.add(`${targetPkg.name}:${sub}`);
        enqueue(joinPkgPath(targetPkg.root, mod.path));
      }
    }
  }
  return { keptEntries, keptModules, visitedFiles };
};

export const loadSlicedShowcaseWorkspace = (
  targetsByPackage: Readonly<Record<string, readonly string[]>>,
  options: { readonly keepExports?: boolean } = {},
): { readonly cfg: string; readonly files: readonly DirectoryFile[] } => {
  const { cfg, files } = loadShowcaseWorkspaceCached();
  const parsed = JSON.parse(cfg) as RawShowcaseConfig;
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const { keptEntries, keptModules, visitedFiles } = traceShowcaseReachable(
    parsed,
    fileByPath,
    targetsByPackage,
  );
  const rawPkgs = parsed.packages
    .map((pkg) => {
      const entries = pkg.manifest.entries.filter((e) => keptEntries.has(`${pkg.name}:${e.name}`));
      const modules = (pkg.manifest.modules ?? []).filter((m) =>
        keptModules.has(`${pkg.name}:${m.subpath}`),
      );
      if (entries.length === 0 && modules.length === 0) return null;
      return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  const keptNames = new Set(rawPkgs.map((p) => p.name));
  const packages = rawPkgs.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      dependencies: (pkg.manifest.dependencies ?? []).filter((d) => keptNames.has(d.name)),
    },
  }));
  const keptProducts = options.keepExports
    ? new Set(
        packages.flatMap((pkg) =>
          pkg.manifest.entries.flatMap((e) => entryProductSelectors(pkg, e, fileByPath)),
        ),
      )
    : undefined;
  const exports = keptProducts
    ? (parsed.exports ?? []).filter((e) =>
        keptProducts.has(`${e.entry.packageName}:${e.entry.entryName}`),
      )
    : [];
  return {
    cfg: JSON.stringify({ ...parsed, packages, exports, packs: [] }),
    files: files.filter((f) => visitedFiles.has(f.path)),
  };
};

export const sliceShowcaseWorkspaceCached = (
  targetsByPackage: Readonly<Record<string, readonly string[]>>,
  options: { readonly keepExports?: boolean } = {},
): DirectorySuccess => {
  const { cfg, files } = loadSlicedShowcaseWorkspace(targetsByPackage, options);
  return compileDirectoryDiskCached(cfg, files, loadStdLibsCached());
};

export const compileShowcaseFullBenchOnly = (): DirectorySuccess => {
  if (process.env.ASHFOX_FULL_BENCH !== '1') {
    throw new Error('Full showcase compilation is restricted to ASHFOX_FULL_BENCH=1');
  }
  const { cfg, files } = loadShowcaseWorkspaceCached();
  return compileDirectoryDiskCached(cfg, files, loadStdLibsCached());
};

/**
 * Drops the declared modules no kept entry reaches: a subset that keeps a package but not the
 * entries that import its modules (e.g. structure kits only worlds stamp) must not declare them.
 */
const pruneUnreachedModules = (
  packages: readonly RawShowcasePackage[],
  files: readonly DirectoryFile[],
): RawShowcasePackage[] => {
  const targets = Object.fromEntries(
    packages.map((p) => [p.name, p.manifest.entries.map((e) => e.name)]),
  );
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const { keptModules } = traceShowcaseReachable({ packages }, fileByPath, targets);
  const pruned = packages
    .map((pkg) => {
      const modules = (pkg.manifest.modules ?? []).filter((m) =>
        keptModules.has(`${pkg.name}:${m.subpath}`),
      );
      return { ...pkg, manifest: { ...pkg.manifest, modules } };
    })
    .filter((pkg) => pkg.manifest.entries.length > 0 || pkg.manifest.modules.length > 0);
  const keptNames = new Set(pruned.map((p) => p.name));
  return pruned.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      dependencies: (pkg.manifest.dependencies ?? []).filter((d) => keptNames.has(d.name)),
    },
  }));
};
const compileShowcaseFilteredCached = (
  includePackage: (pkg: RawShowcasePackage) => RawShowcasePackage | null,
  includeFile: (file: DirectoryFile) => boolean,
): DirectorySuccess => {
  const { cfg, files } = loadShowcaseWorkspaceCached();
  const parsed = JSON.parse(cfg) as RawShowcaseConfig;
  const keptPackages = pruneUnreachedModules(
    parsed.packages.map(includePackage).filter((pkg): pkg is RawShowcasePackage => pkg !== null),
    files.filter(includeFile),
  );
  const declared = new Set(
    keptPackages.flatMap((p) =>
      [...p.manifest.entries, ...(p.manifest.modules ?? [])].map((e) =>
        joinPkgPath(p.root, e.path),
      ),
    ),
  );
  const keptFiles = files.filter((f) => includeFile(f) && declared.has(f.path));
  const subsetCfg = JSON.stringify({
    ...parsed,
    packages: keptPackages,
    exports: [],
    packs: [],
  });
  return compileDirectoryDiskCached(subsetCfg, keptFiles, loadStdLibsCached());
};

const SHOWCASE_VFX_NAMES = [
  'flame_cleave',
  'arcane_shockwave',
  'lightning_strike',
  'hearth_embers',
] as const;

export type ShowcaseVfxPresetName = (typeof SHOWCASE_VFX_NAMES)[number];

let cachedShowcaseVfx: Readonly<Record<ShowcaseVfxPresetName, VfxRecipe>> | null = null;

export const compileShowcaseVfxRecipesCached = (): Readonly<
  Record<ShowcaseVfxPresetName, VfxRecipe>
> => {
  if (cachedShowcaseVfx) return cachedShowcaseVfx;
  const wanted = new Set<string>(SHOWCASE_VFX_NAMES);
  const compiled = compileShowcaseFilteredCached(
    (p) => {
      if (p.root !== 'assets/vfx') return null;
      return {
        ...p,
        manifest: {
          ...p.manifest,
          entries: p.manifest.entries.filter((e) => wanted.has(e.name)),
        },
      };
    },
    (f) =>
      f.path.startsWith('assets/vfx/') &&
      SHOWCASE_VFX_NAMES.some((name) => f.path === `assets/vfx/${name}.ashfox`),
  );
  const out: Partial<Record<ShowcaseVfxPresetName, VfxRecipe>> = {};
  for (const product of compiled.products) {
    if (product.kind === 'vfx' && wanted.has(product.vfx.name)) {
      out[product.vfx.name as ShowcaseVfxPresetName] = product.recipe;
    }
  }
  for (const name of SHOWCASE_VFX_NAMES) {
    assert.ok(out[name], `Missing compiled showcase VFX recipe ${name}`);
  }
  cachedShowcaseVfx = deepFreeze(out as Record<ShowcaseVfxPresetName, VfxRecipe>);
  return cachedShowcaseVfx;
};
