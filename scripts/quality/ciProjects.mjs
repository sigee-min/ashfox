import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import modules from './moduleGraph.js';

export const root = path.resolve(import.meta.dirname, '../..');
export const buildDir = '.cache/types';
export const digest = (value) => createHash('sha256').update(value).digest('hex');

const group = (file) => {
  if (file.startsWith('scripts/tests/')) return 'shared-fixtures';
  const [tree, pkg, task] = file.split('/');
  if (!['apps', 'packages'].includes(tree) || !/^[\w.-]+$/.test(pkg))
    throw new Error('Missing TypeScript owner: ' + file);
  if (task === 'tests' && !file.endsWith('.test.ts')) return 'shared-fixtures';
  return tree + '-' + pkg + (task === 'tests' ? '-tests' : '-src');
};

const repositoryFiles = (dir) => {
  const config = ts.readConfigFile(path.join(dir, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(config.error.messageText);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dir);
  if (parsed.errors.length) throw new Error(parsed.errors[0].messageText);
  return parsed;
};

const inputs = (dir, graph) => {
  const { fileNames, options } = repositoryFiles(dir);
  const sources = new Map(
    fileNames
      .sort()
      .map((file) => [file, graph?.sources.get(file) ?? fs.readFileSync(file, 'utf8')]),
  );
  if (!graph)
    return {
      sources,
      edges: modules.dependencyGraph(fileNames, sources, options, [], { includeTypes: true }),
    };
  const edges = new Map();
  for (const [file, source] of sources) {
    const refs = modules.importSpecifiers(source, file, true);
    edges.set(
      file,
      refs.map((spec) => graph.resolveSource(file, spec)).filter((target) => sources.has(target)),
    );
  }
  return { sources, edges };
};

const addData = (project, file, source, relative) => {
  for (const spec of modules.importSpecifiers(source, file, true)) {
    if (!spec.startsWith('.') || !spec.endsWith('.json')) continue;
    const json = path.resolve(path.dirname(file), spec);
    if (project.files.includes(relative(json))) continue;
    project.files.push(relative(json));
    project.hashes.push(digest(fs.readFileSync(json)));
  }
};

const collectProjects = (dir, graph) => {
  const { sources, edges } = inputs(dir, graph);
  const projects = new Map();
  const relative = (file) => path.relative(dir, file).replaceAll(path.sep, '/');
  for (const [file, source] of sources) {
    const name = relative(file);
    const id = group(name);
    if (!projects.has(id)) projects.set(id, { id, files: [], hashes: [], deps: new Set() });
    const project = projects.get(id);
    project.files.push(name);
    project.hashes.push(digest(source));
    addData(project, file, source, relative);
    for (const dep of edges.get(file)) {
      const other = group(relative(dep));
      if (other !== id) {
        project.deps.add(other);
      }
    }
  }
  const ambient = 'packages/internal-contracts/src/sdkAssets.d.ts';
  if (fs.existsSync(path.join(dir, ambient))) {
    for (const project of projects.values()) {
      if (project.files.includes(ambient)) continue;
      project.files.push(ambient);
      project.hashes.push(digest(fs.readFileSync(path.join(dir, ambient))));
    }
  }
  return projects;
};

const configFor = ({ id, files, deps }) => ({
  extends: '../../../tsconfig.json',
  compilerOptions: {
    composite: true,
    noEmit: false,
    emitDeclarationOnly: true,
    declaration: true,
    rootDir: '../../..',
    outDir: '../' + id + '/out',
    tsBuildInfoFile: '../' + id + '/build.tsbuildinfo',
    ...(!id.endsWith('-src')
      ? { target: 'ES2022', jsx: 'react-jsx', noUnusedLocals: false, noUnusedParameters: false }
      : {}),
  },
  include: [],
  files: files.map((file) => '../../../' + file),
  references: [...deps].sort().map((dep) => ({ path: './' + dep + '.json' })),
});

const commonInputs = (dir) => {
  const inputs = [
    'scripts/quality/ciTypeCache.mjs',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'scripts/quality/ciProjects.mjs',
    'scripts/quality/moduleGraph.js',
    'scripts/quality/ciTypes.mjs',
  ];
  const hashes = inputs.map((file) =>
    digest(fs.readFileSync(path.join(file.startsWith('scripts/') ? root : dir, file))),
  );
  return digest(
    JSON.stringify([
      hashes,
      ts.version,
      process.version,
      process.platform,
      process.arch,
      process.env.NODE_OPTIONS ?? '',
    ]),
  );
};

const reverseClosure = (projects, changed) => {
  if (!changed) return new Set(projects.keys());
  const selected = new Set();
  for (const { id, files } of projects.values()) {
    if (changed.some((file) => files.includes(file))) selected.add(id);
  }
  for (const file of changed.filter((file) => /\.[cm]?tsx?$/.test(file))) selected.add(group(file));
  const consumers = new Map();
  for (const { id, deps } of projects.values()) {
    for (const dep of deps) {
      if (!consumers.has(dep)) consumers.set(dep, []);
      consumers.get(dep).push(id);
    }
  }
  for (const id of selected) for (const consumer of consumers.get(id) ?? []) selected.add(consumer);
  return selected;
};

export const typeProjects = (changed = null, graph, dir = root) => {
  const projects = collectProjects(dir, graph);
  const selected = reverseClosure(projects, changed);
  const common = commonInputs(dir);
  const planned = new Map();
  const visiting = new Set();
  const visit = (id) => {
    if (planned.has(id)) return planned.get(id).key;
    if (visiting.has(id)) throw new Error('TypeScript project cycle at ' + id);
    visiting.add(id);
    const project = projects.get(id);
    const config = configFor(project);
    const keys = [...project.deps].sort().map(visit);
    const key =
      'types-' + id + '-' + digest(JSON.stringify([common, config, project.hashes, keys]));
    planned.set(id, { id, key, config, selected: selected.has(id) });
    visiting.delete(id);
    return key;
  };
  for (const id of [...selected].sort()) if (projects.has(id)) visit(id);
  return [...planned.values()];
};
