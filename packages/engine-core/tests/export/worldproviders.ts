import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DirectoryFile } from '../../src';
import { prepareWorldWorkspaceEntry } from '../../src/exports/world';
import { collectEntryClosure } from '../../src/project/directory/closure';
import { readDirectoryWorkspace } from '../../src/project/directory/read';
import { sliceWorkspace } from '../../src/project/directory/slice';
import { inspectNativeSource } from '../../src/project/directory/source';
import { propSource, markerFile, finishFile, markerPackage } from '../support/propmodel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_ROOT = path.join(REPO_ROOT, 'packages/library/std');

const walkAshfox = (dir: string, rel = '', out: DirectoryFile[] = []): DirectoryFile[] => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkAshfox(full, next, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      out.push({
        path: `library/std/${next}`,
        source: fs.readFileSync(full, 'utf8'),
      });
    }
  }
  return out;
};
export const STD_FILES = walkAshfox(STD_ROOT);

export const worldSource = `ashfox 1
world prop_lookup_world {
  outputs = [glb];
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 42; }
  region meadow { landform = basin; at = (0, 0); radius = 50; elevation = 24; climate = temperate; }
  poi lamp { asset = wall_lantern; at = (0.5, 0.5); }
}`;
const makePackage = (name: string, root: string, ids: readonly string[]) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package',
    version: 1,
    entries: ids.map((id) => ({ name: id, path: `${id}.ashfox` })),
    modules: [],
    dependencies: name === 'worlds' ? [] : [{ name: 'markers' }],
  },
});

export const worldWorkspaceConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'world_models_lookup',
  packages: [
    makePackage('models', 'assets/models/props', ['wall_lantern']),
    markerPackage,
    makePackage('worlds', 'assets/worlds', ['prop_lookup_world']),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
const benchSource = propSource('village_bench');
export const benchA = 'assets/models/local_a/village_bench.ashfox';
export const benchB = 'assets/models/local_b/village_bench.ashfox';
export const worldPath = (id: string) => `assets/worlds/${id}.ashfox`;
export const benchWorld = (id: string, model?: string) => ({
  path: worldPath(id),
  source: worldSource
    .replace('prop_lookup_world', id)
    .replace(
      '  outputs',
      `${model ? `  import "../${model.slice('assets/'.length)}" as model;\n` : ''}  outputs`,
    )
    .replace('wall_lantern', 'village_bench')
    .replace('at = (0.5, 0.5)', model === benchA ? 'at = (0, 0.5)' : 'at = (0.5, 0.5)'),
});
export const benchWorkspace = (worlds: readonly DirectoryFile[], samePackage: boolean) => {
  const modules = [benchA, benchB].map((file) => {
    const rel = file.slice('assets/models/'.length);
    return { path: rel, subpath: `./${rel.slice(0, -'.ashfox'.length)}` };
  });
  const props = makePackage('models', 'assets/models', []);
  const splitPackages = [
    makePackage('local_a', 'assets/models/local_a', ['village_bench']),
    makePackage('local_b', 'assets/models/local_b', ['village_bench']),
  ];
  const config = {
    ...readDirectoryWorkspace(worldWorkspaceConfig),
    packages: [
      markerPackage,
      ...(samePackage ? [{ ...props, manifest: { ...props.manifest, modules } }] : splitPackages),
      makePackage(
        'worlds',
        'assets/worlds',
        worlds.map((world) => path.basename(world.path, '.ashfox')),
      ),
    ],
  };
  const files = [
    ...STD_FILES,
    markerFile(),
    finishFile(['wall_lantern', 'village_bench']),
    { path: benchA, source: benchSource },
    {
      path: benchB,
      source: propSource('wall_lantern').replace('model wall_lantern', 'model village_bench'),
    },
    ...worlds,
  ];
  return { config: readDirectoryWorkspace(JSON.stringify(config)), files };
};

export const previewBench = (
  { config, files }: ReturnType<typeof benchWorkspace>,
  entryPath: string,
) => {
  const meta = new Map(
    files.map((file) => [file.path, inspectNativeSource(file.source, file.path)]),
  );
  const closure = collectEntryClosure(entryPath, config.packages, meta);
  assert.ok(closure.ok);
  const paths = new Set(closure.paths);
  assert.ok(paths.has(benchA) && paths.has(benchB));
  const slice = sliceWorkspace({
    config,
    keepEntryPaths: new Set([entryPath]),
    keepModulePaths: paths,
    includeUndeclaredDeps: true,
    dropEmptyPackages: true,
  });
  return prepareWorldWorkspaceEntry(
    slice.configJson,
    files.filter((file) => paths.has(file.path)),
  );
};
