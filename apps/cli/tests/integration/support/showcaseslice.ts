import { runJson } from './observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { elaborateModelVariants } from '@ashfox/engine-core';

// Slices of the showcase workspace, derived from its manifest, so CLI tests that run
// single-threaded (ASHFOX_JOBS=1) split the whole-showcase check and build into bounded units.
// A slice keeps its seed entries plus every source they import; nothing is listed by hand.

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
export const SHOWCASE = path.join(REPO_ROOT, 'docs/showcase');

interface ManifestFile {
  readonly path: string;
}
interface ShowcaseEntry extends ManifestFile {
  readonly name: string;
}
interface ShowcaseModule extends ManifestFile {
  readonly subpath: string;
}
interface ShowcasePackage {
  readonly name: string;
  readonly root: string;
  readonly manifest: { entries: ShowcaseEntry[]; modules: ShowcaseModule[] };
}
interface ShowcaseConfig {
  libraries?: { name: string; as?: string }[];
  packages: ShowcasePackage[];
  exports: {
    name: string;
    entry: { packageName: string; entryName: string };
  }[];
  packs: { name: string; assets: { source: string }[] }[];
}

/** One entry of the showcase manifest, as `<package>/<entry>`. */
export type EntryKey = string;

export interface ShowcaseSlice {
  readonly id: string;
  readonly seeds: readonly EntryKey[];
}

const readConfig = (root: string): ShowcaseConfig =>
  JSON.parse(fs.readFileSync(path.join(root, '.ashfoxworkspace'), 'utf8')) as ShowcaseConfig;

const entryKey = (pkg: ShowcasePackage, entry: ShowcaseEntry): EntryKey =>
  `${pkg.name}/${entry.name}`;

/** Canonical product keys emitted by one source (one per elaborated variant, or the entry itself). */
export const entrySourceProductKeys = (
  packageName: string,
  entryName: string,
  source: string,
  sourcePath: string,
): readonly EntryKey[] => {
  if (!/\bvariant\b/.test(source)) return [`${packageName}/${entryName}`];
  const variants = elaborateModelVariants(source, sourcePath);
  return variants.length > 0
    ? variants.map((v) => `${packageName}/${v.modelId}`)
    : [`${packageName}/${entryName}`];
};

const entryProductKeys = (
  root: string,
  pkg: ShowcasePackage,
  entry: ShowcaseEntry,
): readonly EntryKey[] =>
  entrySourceProductKeys(
    pkg.name,
    entry.name,
    fs.readFileSync(path.join(root, pkg.root, entry.path), 'utf8'),
    entry.path,
  );

const expectedProductKeys = (root: string, seeds: readonly EntryKey[]): readonly EntryKey[] => {
  const seedSet = new Set(seeds);
  return readConfig(root).packages.flatMap((pkg) =>
    pkg.manifest.entries
      .filter((e) => seedSet.has(entryKey(pkg, e)))
      .flatMap((e) => entryProductKeys(root, pkg, e)),
  );
};

const isWorldSource = (pkg: ShowcasePackage, entry: ShowcaseEntry): boolean =>
  /^world\s/m.test(fs.readFileSync(path.join(SHOWCASE, pkg.root, entry.path), 'utf8'));

/** Source paths for the authored world previews, in manifest order. */
export const showcaseWorldFiles = (): readonly string[] =>
  readConfig(SHOWCASE).packages.flatMap((pkg) =>
    pkg.manifest.entries
      .filter((entry) => isWorldSource(pkg, entry))
      .map((entry) => path.join(SHOWCASE, pkg.root, entry.path)),
  );

/** Every showcase entry, in manifest order. */
export const showcaseEntries = (): readonly EntryKey[] =>
  readConfig(SHOWCASE).packages.flatMap((pkg) => pkg.manifest.entries.map((e) => entryKey(pkg, e)));

/** Entries of one showcase package, in manifest order. */
export const showcasePackageEntries = (packageName: string): readonly EntryKey[] => {
  const pkg = readConfig(SHOWCASE).packages.find((p) => p.name === packageName);
  assert.ok(pkg, `showcase package ${packageName}`);
  return pkg.manifest.entries.map((e) => entryKey(pkg, e));
};

/**
 * Check slices: one per entry-bearing package, except that each world entry is its own
 * slice (`world:<entry>`), since one world compiles its whole structure closure.
 */
export const showcaseCheckSlices = (): readonly ShowcaseSlice[] =>
  readConfig(SHOWCASE).packages.flatMap((pkg) => {
    const worlds = pkg.manifest.entries.filter((e) => isWorldSource(pkg, e));
    const rest = pkg.manifest.entries.filter((e) => !worlds.includes(e));
    return [
      ...(rest.length > 0 ? [{ id: pkg.name, seeds: rest.map((e) => entryKey(pkg, e)) }] : []),
      ...worlds.map((e) => ({
        id: `world:${e.name}`,
        seeds: [entryKey(pkg, e)],
      })),
    ];
  });

/** The `index`-th of `total` round-robin parts of `items` (1-based), failing on gaps. */
export const roundRobinPart = <T>(items: readonly T[], index: number, total: number): T[] => {
  assert.ok(index >= 1 && index <= total);
  const parts = Array.from({ length: total }, (_, part) =>
    items.filter((_, i) => i % total === part),
  );
  assert.equal(parts.flat().length, items.length, 'round-robin parts cover every item once');
  return parts[index - 1]!;
};

/** Throws unless the slices cover every showcase entry exactly once. */
export const assertSlicesPartitionShowcase = (slices: readonly ShowcaseSlice[]): void => {
  const seeds = slices.flatMap((slice) => slice.seeds);
  assert.equal(new Set(seeds).size, seeds.length, 'showcase slices overlap');
  assert.deepEqual([...seeds].sort(), [...showcaseEntries()].sort(), 'showcase slices cover');
};

const importTarget = (config: ShowcaseConfig, root: string, from: string, spec: string) => {
  if (spec.startsWith('.')) return path.resolve(path.dirname(from), spec);
  const dependency = config.libraries?.find((d) => spec.startsWith((d.as ?? d.name) + '/'));
  const slash = spec.indexOf('/');
  const pkg = config.packages.find((p) => p.name === (dependency?.name ?? spec.slice(0, slash)));
  if (dependency && !pkg) return;
  const module = pkg?.manifest.modules.find((m) => m.subpath === `./${spec.slice(slash + 1)}`);
  assert.ok(pkg && module, `unresolved showcase import "${spec}" in ${from}`);
  return path.join(root, pkg.root, module.path);
};

/**
 * Copies the showcase to `destDir`, keeping the seed entries, every source they reach and
 * the exports and pack assets of the kept entries. With `seedsOnly`, imported entries that
 * are not seeds become plain modules, so only the seeds are products of the slice. Returns
 * the sliced workspace config path.
 */
export const materializeShowcaseSlice = (
  destDir: string,
  seeds: readonly EntryKey[],
  seedsOnly = false,
  sourceOverrides?: Readonly<Record<string, string>>,
  sourceRoot = SHOWCASE,
): string => {
  fs.cpSync(sourceRoot, destDir, {
    recursive: true,
    filter: (p) => !p.split(path.sep).some((part) => part === 'dist' || part === '.ashfox-cache'),
  });
  for (const [file, source] of Object.entries(sourceOverrides ?? {})) {
    fs.writeFileSync(path.join(destDir, file), source);
  }
  const config = readConfig(destDir);
  const fileOf = (pkg: ShowcasePackage, file: ManifestFile) =>
    path.join(destDir, pkg.root, file.path);
  const pending = config.packages.flatMap((pkg) =>
    pkg.manifest.entries.filter((e) => seeds.includes(entryKey(pkg, e))).map((e) => fileOf(pkg, e)),
  );
  assert.equal(pending.length, seeds.length, `unknown showcase seed in ${seeds.join(', ')}`);
  const kept = new Set<string>();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (kept.has(file)) continue;
    kept.add(file);
    // A pack also reaches the files it forwards as structures, props and actors.
    const reached = /(?:import|export (?:structure|prop|actor) \w+ =)\s+"([^"]+)"/g;
    for (const match of fs.readFileSync(file, 'utf8').matchAll(reached)) {
      const target = importTarget(config, destDir, file, match[1]!);
      if (target) pending.push(target);
    }
  }
  const prune = (dir: string): void => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) prune(full);
      else if (item.name.endsWith('.ashfox') && !kept.has(full)) fs.rmSync(full);
    }
  };
  prune(path.join(destDir, 'assets'));
  const keptProducts = new Set<EntryKey>();
  for (const pkg of config.packages) {
    const files = pkg.manifest.entries.filter((e) => kept.has(fileOf(pkg, e)));
    const entries = seedsOnly ? files.filter((e) => seeds.includes(entryKey(pkg, e))) : files;
    // A demoted entry stays a declared source, so its importers still compile against it.
    const demoted = files
      .filter((e) => !entries.includes(e))
      .map((e) => ({ subpath: `./slice-${e.name}`, path: e.path }));
    pkg.manifest.entries = entries;
    pkg.manifest.modules = [
      ...pkg.manifest.modules.filter((m) => kept.has(fileOf(pkg, m))),
      ...demoted,
    ];
    for (const e of entries) {
      for (const productKey of entryProductKeys(destDir, pkg, e)) keptProducts.add(productKey);
    }
  }
  config.exports = config.exports.filter((e) =>
    keptProducts.has(`${e.entry.packageName}/${e.entry.entryName}`),
  );
  const exportNames = new Set(config.exports.map((e) => e.name));
  config.packs = config.packs
    .map((pack) => ({
      ...pack,
      assets: pack.assets.filter((a) => exportNames.has(a.source)),
    }))
    .filter((pack) => pack.assets.length > 0);
  const cfgPath = path.join(destDir, '.ashfoxworkspace');
  fs.writeFileSync(cfgPath, `${JSON.stringify(config, null, 2)}\n`);
  return cfgPath;
};

export interface CheckedProduct {
  readonly kind: string;
  readonly entry: { readonly packageName: string; readonly entryName: string };
  readonly audit?: {
    readonly passed: boolean;
    readonly score: number;
    readonly grade: string;
  };
}

/**
 * Runs `ashfox check --no-cache` over one sliced showcase workspace whose only entries are
 * `seeds` and asserts every audited product passes as excellent. Imported entries compile as
 * modules here; their own audits run in the slice that seeds them, so each entry is checked
 * once. Returns the checked products.
 */
export const checkShowcaseSlice = async (
  destDir: string,
  seeds: readonly EntryKey[],
): Promise<readonly CheckedProduct[]> => {
  const cfgPath = materializeShowcaseSlice(destDir, seeds, true);
  const json = await runJson('check', '--json', '--no-cache', cfgPath);
  assert.equal(json.ok, true);
  const products = json.result.products as CheckedProduct[];
  // Every seed stays a declared entry; variant matrices emit one product per declared variant.
  const expected = expectedProductKeys(destDir, seeds);
  const actual = products.map((p) => `${p.entry.packageName}/${p.entry.entryName}`);
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    `${products.length} products for ${expected.length}`,
  );
  for (const prod of products) {
    if (prod.audit) {
      assert.equal(prod.audit.passed, true, prod.entry.entryName);
      assert.ok(prod.audit.score >= 85, `${prod.entry.entryName} scored ${prod.audit.score}`);
      assert.equal(prod.audit.grade, 'excellent');
    }
  }
  return products;
};
