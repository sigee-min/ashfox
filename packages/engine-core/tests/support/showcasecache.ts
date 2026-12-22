import assert from 'node:assert/strict';
import v8 from 'node:v8';
import type { FixtureCodec } from './fixturecache';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { joinPackagePath, resolveWorkspaceImport } from '../../src/project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../src/project/directory/contract';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { sliceWorkspace } from '../../src/project/directory/slice';
import { extractSourceImports } from '../../src/project/stdlib';
import type { WorkspacePackage } from '../../src/project/workspace';
import type { AssetEntry } from '../../src/project/workspace/contract';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached } from './stdlibs';
import type { VfxRecipe } from '../../src/vfx/contract';
import { deepFreeze } from '../../src/immutable';
import { elaborateModelVariants } from '../../src/project/program/asset/variants';
import { fixtureCompilerHash, fixtureKey, sharedFixture } from './fixturecache';

const BYTES_TAG = '__ashfoxImmutableBytes';

const freezeBytes = (bytes: Uint8Array) =>
  Object.freeze({
    length: bytes.length,
    at: (index: number) =>
      Number.isSafeInteger(index) && index >= 0 && index < bytes.length ? bytes[index] : undefined,
    copy: () => new Uint8Array(bytes),
    *[Symbol.iterator]() {
      for (let i = 0; i < bytes.length; i += 1) yield bytes[i]!;
    },
  });

const isImmutableBytesLike = (
  value: object,
): value is {
  readonly length: number;
  readonly at: unknown;
  readonly copy: () => Uint8Array;
} =>
  'copy' in value &&
  'at' in value &&
  'length' in value &&
  typeof value.copy === 'function' &&
  typeof value.at === 'function';

const transformV8 = (
  value: unknown,
  dehydrate: boolean,
  seen: WeakMap<object, unknown>,
): unknown => {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (dehydrate && isImmutableBytesLike(value)) {
    const tagged = { [BYTES_TAG]: value.copy() };
    seen.set(value, tagged);
    return tagged;
  }
  if (!dehydrate && BYTES_TAG in value) {
    const wrapped = freezeBytes((value as Record<string, Uint8Array>)[BYTES_TAG]!);
    seen.set(value, wrapped);
    return wrapped;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = dehydrate ? new Array(value.length) : value;
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) out[i] = transformV8(value[i], dehydrate, seen);
    return out;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value.entries())
      out.set(transformV8(k, dehydrate, seen), transformV8(v, dehydrate, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value.values()) out.add(transformV8(v, dehydrate, seen));
    return out;
  }
  const rec = value as Record<string, unknown>;
  const out = dehydrate ? {} : rec;
  seen.set(value, out);
  for (const key of Object.keys(rec)) out[key] = transformV8(rec[key], dehydrate, seen);
  return out;
};

const DIRECTORY_CODEC: FixtureCodec<DirectorySuccess> = {
  encode: (compiled) => v8.serialize(transformV8(compiled, true, new WeakMap())),
  decode: (bytes) => {
    const decoded = transformV8(v8.deserialize(bytes), false, new WeakMap()) as DirectorySuccess;
    assert.equal(decoded?.ok, true, 'Published fixture is not a successful directory compile');
    return decoded;
  },
};

const repoRoot = (): string => path.resolve(__dirname, '../../../..');

export type DirectorySuccess = Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>;

let cachedShowcaseInput: {
  readonly cfg: string;
  readonly files: readonly DirectoryFile[];
} | null = null;
let memoryCache: Map<string, DirectorySuccess> | null = null;
const getMemoryCache = (): Map<string, DirectorySuccess> => (memoryCache ??= new Map());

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
  const dir = path.join(repoRoot(), 'docs/showcase');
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
    compiler: fixtureCompilerHash(),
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

export const showcaseEntryNames = (name: string): string[] => {
  const workspace = readDirectoryWorkspace(loadShowcaseWorkspaceCached().cfg);
  const pkg = workspace.packages.find((p) => p.name === name);
  assert.ok(pkg, name);
  return pkg.manifest.entries.map((entry) => entry.name);
};

const entryProductSelectors = (
  pkg: WorkspacePackage,
  entry: AssetEntry,
  fileByPath: ReadonlyMap<string, DirectoryFile>,
): readonly string[] => {
  const source = fileByPath.get(joinPackagePath(pkg.root, entry.path))?.source ?? '';
  if (!/\bvariant\b/.test(source)) return [`${pkg.name}:${entry.name}`];
  const variants = elaborateModelVariants(source, entry.path);
  return variants.length > 0
    ? variants.map((v) => `${pkg.name}:${v.modelId}`)
    : [`${pkg.name}:${entry.name}`];
};

/** Manifest entry owning a compiled model name, including `variant` matrix products. */
const findShowcaseEntry = (
  pkg: WorkspacePackage,
  entryName: string,
  fileByPath: ReadonlyMap<string, DirectoryFile>,
) =>
  pkg.manifest.entries.find((e) => e.name === entryName) ??
  pkg.manifest.entries.find((e) =>
    entryProductSelectors(pkg, e, fileByPath).includes(`${pkg.name}:${entryName}`),
  );

const traceShowcaseReachable = (
  config: DirectoryWorkspace,
  fileByPath: ReadonlyMap<string, DirectoryFile>,
  targetsByPackage: Readonly<Record<string, readonly string[]>>,
) => {
  const pkgByName = new Map(config.packages.map((p) => [p.name, p]));
  const rootEntries: { readonly pkg: WorkspacePackage; readonly entry: AssetEntry }[] = [];
  const keepEntryPaths = new Set<string>();
  const visitedFiles = new Set<string>();
  const queue: string[] = [];
  const enqueue = (filePath: string): void => {
    if (!visitedFiles.has(filePath) && fileByPath.has(filePath)) {
      visitedFiles.add(filePath);
      queue.push(filePath);
    }
  };
  for (const [pkgName, entryNames] of Object.entries(targetsByPackage)) {
    const pkg = pkgByName.get(pkgName);
    if (!pkg) throw new Error(`Unknown showcase package: ${pkgName}`);
    for (const entryName of entryNames) {
      const entry = findShowcaseEntry(pkg, entryName, fileByPath);
      if (!entry) throw new Error(`Unknown showcase entry ${pkgName}:${entryName}`);
      const entryPath = joinPackagePath(pkg.root, entry.path);
      if (!keepEntryPaths.has(entryPath)) {
        keepEntryPaths.add(entryPath);
        rootEntries.push({ pkg, entry });
      }
      enqueue(entryPath);
    }
  }
  while (queue.length > 0) {
    const current = queue.pop()!;
    const source = fileByPath.get(current)?.source ?? '';
    for (const spec of extractSourceImports(source)) {
      const target = resolveWorkspaceImport(config.packages, current, spec, true);
      if (target) enqueue(target);
    }
  }
  return { rootEntries, keepEntryPaths, visitedFiles };
};

export const loadSlicedShowcaseWorkspace = (
  targetsByPackage: Readonly<Record<string, readonly string[]>>,
  options: { readonly keepExports?: boolean } = {},
  { cfg, files } = loadShowcaseWorkspaceCached(),
): { readonly cfg: string; readonly files: readonly DirectoryFile[] } => {
  const config = readDirectoryWorkspace(cfg);
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  const { rootEntries, keepEntryPaths, visitedFiles } = traceShowcaseReachable(
    config,
    fileByPath,
    targetsByPackage,
  );
  const keptProducts = options.keepExports
    ? new Set(
        rootEntries.flatMap(({ pkg, entry }) => entryProductSelectors(pkg, entry, fileByPath)),
      )
    : undefined;
  const exports = keptProducts
    ? config.exports.filter((e) => keptProducts.has(`${e.entry.packageName}:${e.entry.entryName}`))
    : [];
  const { configJson } = sliceWorkspace({
    config,
    keepEntryPaths,
    keepModulePaths: visitedFiles,
    dropEmptyPackages: true,
    includeUndeclaredDeps: true,
    exports,
  });
  return {
    cfg: configJson,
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

let cachedShowcaseVfx: Readonly<Record<string, VfxRecipe>> | undefined;

export const compileShowcaseVfxRecipesCached = (): Readonly<Record<string, VfxRecipe>> => {
  if (cachedShowcaseVfx) return cachedShowcaseVfx;
  const names = showcaseEntryNames('vfx');
  const compiled = sliceShowcaseWorkspaceCached({ vfx: names });
  const recipes: Record<string, VfxRecipe> = {};
  for (const product of compiled.products) {
    assert.equal(product.kind, 'vfx');
    recipes[product.entry.entryName] = product.recipe;
  }
  assert.deepEqual(Object.keys(recipes).sort(), names.sort());
  assert.equal(names.length, 5);
  cachedShowcaseVfx = deepFreeze(recipes);
  return cachedShowcaseVfx;
};
