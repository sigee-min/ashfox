import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStandaloneWorkspace, type DirectoryFile } from '@ashfox/engine-core';
import { resolveStdLibraryFiles } from '../../../src/node/stdlib';

export const REPO_ROOT = path.resolve(__dirname, '../../../../..');
export const SHOWCASE_ASSETS = path.join(REPO_ROOT, 'docs/showcase/assets');

export const showcaseSource = (rel: string): string =>
  fs.readFileSync(path.join(SHOWCASE_ASSETS, rel), 'utf8');

export const withTempDir = <T>(prefix: string, run: (dir: string) => T): T => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const res = run(dir);
    if (res instanceof Promise) {
      return res.finally(clean) as T;
    }
    clean();
    return res;
  } catch (err) {
    clean();
    throw err;
  }
};

export const writeFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
};

export const pkgSpec = (
  name: string,
  root: string,
  entries: readonly (string | { readonly name: string; readonly path: string })[] = [],
  modules: readonly { readonly subpath: string; readonly path: string }[] = [],
  dependencies: readonly string[] = [],
) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package' as const,
    version: 1 as const,
    entries: entries.map((e) => (typeof e === 'string' ? { name: e, path: `${e}.ashfox` } : e)),
    modules: [...modules],
    dependencies: dependencies.map((d) => ({ name: d })),
  },
});

export const exportSpec = (
  name: string,
  packageName: string,
  entryName: string,
  format: string,
  directory = `dist/${name}`,
) => ({ name, entry: { packageName, entryName }, format, directory });

export const gamePackSpec = (
  name: string,
  assets: readonly { readonly id: string; readonly source: string; readonly path: string }[],
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  name,
  format: 'game_assets' as const,
  directory: 'dist/game',
  archive: false,
  audio: 'wav' as const,
  unitsPerMeter: 1,
  pixelsPerUnit: 16,
  spriteFilter: 'nearest' as const,
  assets,
  ...overrides,
});

export const workspaceConfig = (
  name: string,
  packages: readonly unknown[],
  extra: Readonly<Record<string, unknown>> = {},
) => ({
  format: 'ashfox-workspace' as const,
  version: 1 as const,
  name,
  packages,
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
  ...extra,
});

export const writeWorkspace = (
  dir: string,
  config: Readonly<Record<string, unknown>>,
  files?: Readonly<Record<string, string>>,
): string => {
  fs.mkdirSync(dir, { recursive: true });
  if (files) writeFiles(dir, files);
  const cfg = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(cfg, JSON.stringify(config));
  return cfg;
};

export const standaloneFixture = (
  name: string,
  sourcePath: string,
  source: string,
  extra: readonly DirectoryFile[] = [],
) => {
  const files = resolveStdLibraryFiles([{ path: sourcePath, source }, ...extra]);
  const { configJson } = buildStandaloneWorkspace({
    entries: [{ name, path: sourcePath }],
    filePaths: files.map((f) => f.path),
  });
  return { configuration: configJson, files, sourcePath };
};
