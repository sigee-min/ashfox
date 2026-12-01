import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
} from '../../src/index';
import { deepFreeze } from '../../src/immutable';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

type DirectorySuccess = Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>;

let cachedStdLibs: ReadonlyMap<string, string> | undefined;
let cachedShowcaseInput:
  { readonly cfg: string; readonly files: readonly DirectoryFile[] } | undefined;
const compiledWorkspaceCache = new Map<string, DirectorySuccess>();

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

export const compileDirectoryCached = (
  configText: string,
  files: readonly DirectoryFile[],
  stdLibs: ReadonlyMap<string, string> = loadStdLibsCached(),
): DirectorySuccess => {
  const digest = computeInputDigest(configText, files, stdLibs);
  const existing = compiledWorkspaceCache.get(digest);
  if (existing) return existing;
  const compiled = compileDirectoryWorkspace(configText, files, stdLibs);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  if (!compiled.ok) throw new Error('Expected directory compilation to succeed');
  const frozen = deepFreeze(compiled);
  compiledWorkspaceCache.set(digest, frozen);
  return frozen;
};

export const compileShowcaseCached = (): DirectorySuccess => {
  const { cfg, files } = loadShowcaseWorkspaceCached();
  return compileDirectoryCached(cfg, files, loadStdLibsCached());
};
