import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import {
  compileDirectoryWorkspace,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src/index';
import type { VfxRecipe } from '../../src/vfx/contract';
import { deepFreeze } from '../../src/immutable';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CACHE_SCHEMA_VERSION = 'v3';
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const BYTES_TAG = '__ashfoxImmutableBytes';

export type DirectorySuccess = Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>;

let cachedCompilerHash: string | undefined;
let cachedStdLibs: ReadonlyMap<string, string> | undefined;
let cachedShowcaseInput:
  { readonly cfg: string; readonly files: readonly DirectoryFile[] } | undefined;
const memoryCache = new Map<string, DirectorySuccess>();

const sleepMs = (ms: number): void => {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
};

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
): value is { readonly length: number; readonly at: unknown; readonly copy: () => Uint8Array } =>
  'copy' in value &&
  'at' in value &&
  'length' in value &&
  typeof (value as { copy?: unknown }).copy === 'function' &&
  typeof (value as { at?: unknown }).at === 'function';

const dehydrateForV8 = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value)) return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (isImmutableBytesLike(value)) {
    const tagged = { [BYTES_TAG]: value.copy() };
    seen.set(value, tagged);
    return tagged;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) out[i] = dehydrateForV8(value[i], seen);
    return out;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value.entries()) out.set(dehydrateForV8(k, seen), dehydrateForV8(v, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value.values()) out.add(dehydrateForV8(v, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const key of Object.keys(value)) {
    out[key] = dehydrateForV8((value as Record<string, unknown>)[key], seen);
  }
  return out;
};

const rehydrateFromV8 = (value: unknown, seen: WeakMap<object, unknown>): unknown => {
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value)) return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (BYTES_TAG in value) {
    const wrapped = freezeBytes((value as Record<string, Uint8Array>)[BYTES_TAG]!);
    seen.set(value, wrapped);
    return wrapped;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = rehydrateFromV8(value[i], seen);
    seen.set(value, value);
    return value;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value.entries())
      out.set(rehydrateFromV8(k, seen), rehydrateFromV8(v, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const v of value.values()) out.add(rehydrateFromV8(v, seen));
    return out;
  }
  seen.set(value, value);
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    rec[key] = rehydrateFromV8(rec[key], seen);
  }
  return value;
};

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
  for (const rel of [
    'packages/engine-core/src',
    'packages/audio-core/src',
    'packages/internal-contracts/src',
    'library/std',
  ]) {
    hashDirectoryTree(path.join(REPO_ROOT, rel), rel, hash);
  }
  cachedCompilerHash = hash.digest('hex');
  return cachedCompilerHash;
};

const collectStdLibs = (dir: string, rel: string, out: Map<string, string>): void => {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
};

export const loadStdLibsCached = (): ReadonlyMap<string, string> => {
  if (cachedStdLibs) return cachedStdLibs;
  const out = new Map<string, string>();
  collectStdLibs(path.join(REPO_ROOT, 'library/std'), '', out);
  cachedStdLibs = out;
  return out;
};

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
  const dir = path.join(REPO_ROOT, 'showcase');
  const files: DirectoryFile[] = [];
  walkAshfoxFiles(path.join(dir, 'assets'), 'assets', files);
  cachedShowcaseInput = deepFreeze({
    cfg: fs.readFileSync(path.join(dir, '.ashfoxworkspace'), 'utf8'),
    files,
  });
  return cachedShowcaseInput;
};

const computeInputDigest = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string>,
): string => {
  const hash = crypto.createHash('sha256');
  hash.update(getCompilerSourceHash());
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

const tryReadDiskCache = (cacheFile: string): DirectorySuccess | null => {
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const raw = v8.deserialize(fs.readFileSync(cacheFile));
    const decoded = rehydrateFromV8(raw, new WeakMap()) as DirectorySuccess;
    return decoded && decoded.ok === true ? decoded : null;
  } catch {
    return null;
  }
};

const writeDiskCacheAtomic = (cacheFile: string, compiled: DirectorySuccess): void => {
  const tmpFile = `${cacheFile}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  try {
    const payload = dehydrateForV8(compiled, new WeakMap());
    fs.writeFileSync(tmpFile, v8.serialize(payload));
    fs.renameSync(tmpFile, cacheFile);
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore best-effort cleanup failure.
      }
    }
  }
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const tryReapDeadLock = (lockFile: string): void => {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (raw.length === 0) {
      if (Date.now() - fs.statSync(lockFile).mtimeMs > 2_000) fs.unlinkSync(lockFile);
      return;
    }
    const holderPid = Number(raw);
    if (!Number.isInteger(holderPid) || holderPid <= 0 || !isPidAlive(holderPid)) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Lock vanished or became unreadable while checking liveness.
  }
};

const compileWithLock = (
  cacheFile: string,
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string>,
): DirectorySuccess => {
  const lockFile = `${cacheFile}.lock`;
  while (true) {
    const existing = tryReadDiskCache(cacheFile);
    if (existing) return existing;
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, String(process.pid));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        tryReapDeadLock(lockFile);
        sleepMs(50);
        continue;
      }
      throw err;
    }
    try {
      const raced = tryReadDiskCache(cacheFile);
      if (raced) return raced;
      const compiled = compileDirectoryWorkspace(configText, files, stdLibs);
      assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
      if (!compiled.ok) throw new Error('Expected directory compilation to succeed');
      writeDiskCacheAtomic(cacheFile, compiled);
      return compiled;
    } finally {
      fs.closeSync(fd);
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Ignore best-effort lock cleanup.
      }
    }
  }
};

export const compileDirectoryDiskCached = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string> = loadStdLibsCached(),
): DirectorySuccess => {
  const digest = computeInputDigest(configText, files, stdLibs);
  const inMemory = memoryCache.get(digest);
  if (inMemory) return inMemory;
  const cacheDir = path.join(os.tmpdir(), 'ashfox-showcase-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, `${digest}.v8`);
  const compiled =
    process.env.ASHFOX_NO_SHOWCASE_CACHE === '1'
      ? (() => {
          const out = compileDirectoryWorkspace(configText, files, stdLibs);
          assert.equal(out.ok, true, out.ok ? '' : JSON.stringify(out.diagnostics));
          if (!out.ok) throw new Error('Expected directory compilation to succeed');
          return out;
        })()
      : (tryReadDiskCache(cacheFile) ?? compileWithLock(cacheFile, configText, files, stdLibs));
  const frozen = deepFreeze(compiled);
  memoryCache.set(digest, frozen);
  return frozen;
};

interface RawShowcasePackage {
  readonly name: string;
  readonly root: string;
  readonly manifest: {
    readonly format: string;
    readonly version: number;
    readonly dependencies?: readonly { readonly name: string }[];
    readonly entries: readonly { readonly name: string; readonly path: string }[];
    readonly modules?: readonly { readonly subpath: string; readonly path: string }[];
  };
}

interface RawShowcaseConfig {
  readonly packages: readonly RawShowcasePackage[];
  readonly exports?: readonly {
    readonly name: string;
    readonly entry: { readonly packageName: string; readonly entryName: string };
    readonly [k: string]: unknown;
  }[];
  readonly [k: string]: unknown;
}

const joinPkgPath = (root: string, rel: string): string => {
  const clean = rel.replace(/^\.\//, '');
  return root ? `${root}/${clean}` : clean;
};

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
  for (const [pkgName, entryNames] of Object.entries(targetsByPackage)) {
    const pkg = pkgByName.get(pkgName);
    if (!pkg) throw new Error(`Unknown showcase package: ${pkgName}`);
    for (const entryName of entryNames) {
      const entry = pkg.manifest.entries.find((e) => e.name === entryName);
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
  const exports = options.keepExports
    ? (parsed.exports ?? []).filter((e) =>
        keptEntries.has(`${e.entry.packageName}:${e.entry.entryName}`),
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

const CORE_SHOWCASE_ROOTS = ['assets/models', 'assets/structures'];

const compileShowcaseFilteredCached = (
  includePackage: (pkg: {
    readonly name: string;
    readonly root: string;
    readonly manifest: {
      readonly entries: readonly { readonly name: string; readonly path: string }[];
      readonly modules: readonly unknown[];
    };
  }) => typeof pkg | null,
  includeFile: (file: DirectoryFile) => boolean,
): DirectorySuccess => {
  const { cfg, files } = loadShowcaseWorkspaceCached();
  const parsed = JSON.parse(cfg) as {
    readonly packages: readonly {
      readonly name: string;
      readonly root: string;
      readonly manifest: {
        readonly entries: readonly { readonly name: string; readonly path: string }[];
        readonly modules: readonly unknown[];
      };
    }[];
    readonly [k: string]: unknown;
  };
  const keptPackages = parsed.packages
    .map(includePackage)
    .filter((pkg): pkg is NonNullable<typeof pkg> => pkg !== null);
  const keptFiles = files.filter(includeFile);
  const subsetCfg = JSON.stringify({
    ...parsed,
    packages: keptPackages,
    exports: [],
    packs: [],
  });
  return compileDirectoryDiskCached(subsetCfg, keptFiles, loadStdLibsCached());
};

export const compileShowcaseCoreCached = (): DirectorySuccess =>
  compileShowcaseFilteredCached(
    (p) => (CORE_SHOWCASE_ROOTS.includes(p.root) || p.manifest.entries.length === 0 ? p : null),
    (f) =>
      f.path.startsWith('assets/models/') ||
      f.path.startsWith('assets/structures/') ||
      f.path.startsWith('assets/module/'),
  );

const SHOWCASE_VFX_NAMES = [
  'flame_cleave',
  'arcane_shockwave',
  'lightning_strike',
  'hearth_embers',
] as const;

export type ShowcaseVfxPresetName = (typeof SHOWCASE_VFX_NAMES)[number];

let cachedShowcaseVfx: Readonly<Record<ShowcaseVfxPresetName, VfxRecipe>> | undefined;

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
