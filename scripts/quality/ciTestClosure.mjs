import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import fs from 'node:fs';
import { normRel, toRepoRel, scanRuntimeReads } from './ciRuntimeReads.mjs';

const require = createRequire(import.meta.url);
const {
  affectedEffectfulModules,
  indexConsumers,
  loadModuleClosureIndex,
  resolveModuleClosure,
} = require('./moduleGraph');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CAPTURE_DIR = 'apps/cli/tests/integration';
const CLI_ENTRIES =
  'apps/cli/src/main.ts packages/render-core/src/observation/browser.ts packages/render-core/src/devViewer.ts'.split(
    ' ',
  );
const CLI_BUILD_HELPERS = ['scripts/release/stable.js', 'scripts/release/project.js'];
const { starterPaths } = require('../release/starter');
const CLI_ROOTS = [
  'apps/cli/build.js',
  'apps/cli/run.js',
  'package.json',
  'scripts/release/stable.js',
  'scripts/release/stable.json',
  'scripts/release/validate.js',
  'scripts/release/repository.js',
  'scripts/release/instructions.js',
  'scripts/release/project.js',
  'scripts/release/starter.js',
  'scripts/release/project',
  'docs/public.json',
  'docs/guides',
  'docs/translations',
  'packages/library/std',
  'packages/library/sdk',
  ...starterPaths().map((file) => path.posix.join('docs/showcase', file)),
];
export const ALWAYS_UNIT_BUDGET = Object.freeze({
  // Includes engine units whose dependencies can launch untraced descendants.
  engine: 23,
  cli: 73,
  capture: 16,
});
const entryTargets = (value) =>
  typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(entryTargets);
const readWorkspaceEntries = (root) => {
  const { workspaces } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return new Map(
    workspaces
      .filter((pkg) => pkg.startsWith('packages/'))
      .flatMap((pkg) => {
        const manifest = path.join(root, pkg, 'package.json');
        if (!fs.existsSync(manifest)) return [];
        const { main, types, exports } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        const targets = entryTargets([main, types, exports])
          .map((entry) =>
            path.relative(root, path.resolve(root, pkg, entry)).replaceAll(path.sep, '/'),
          )
          .filter(Boolean);
        return [[pkg, targets]];
      }),
  );
};

// Gamewire runs generated SDKs and copied fixtures in temporary projects.
// Its compiler uses the asset-build worker entrypoints. Keep every other
// launcher conservative, including new ones in the same test closure.
const workerRoot = 'packages/asset-build/src/node';
const wireLaunchers = new Set([
  'packages/engine-core/tests/support/nativewire/native.ts',
  ...[
    'diskCache',
    'job',
    'workerTask',
    'worldChunkPool',
    'configuration',
    'workerPool',
    'workerCore',
    'workerNonWorld',
    'workerWorld',
  ].map((name) => `${workerRoot}/${name}.ts`),
]);

const descendantScope = (root, modules, eager, entry) => {
  let bounded = false;
  for (const file of eager) {
    if (!modules.get(file)?.canLaunchDescendant) continue;
    if (
      entry !== 'packages/engine-core/tests/export/gamewire.test.ts' ||
      !wireLaunchers.has(toRepoRel(file, root))
    )
      return 'unknown';
    bounded = true;
  }
  return bounded ? 'wire' : null;
};

const scanDependencies = ({ root, getScan, closure, relFiles, dataRoots }, initial) => {
  let spawnsCli = false;
  let always = initial;
  for (const absDep of closure.files) {
    const rel = toRepoRel(absDep, root);
    if (!rel) continue;
    relFiles.add(rel);
    if (rel === 'packages/engine-core/src/sdk/library.ts') dataRoots.add('packages/library/sdk');
    if (rel === 'packages/asset-build/src/node/stdlib.ts') dataRoots.add('packages/library/std');
    const scan = /^(?:packages\/engine-core|apps\/cli)\/tests\//.test(rel) ? getScan(absDep) : null;
    if (!scan) continue;
    scan.roots.forEach((r) => dataRoots.add(r));
    spawnsCli ||= scan.spawnsCli;
    always ||= scan.always;
  }
  return { spawnsCli, always };
};

const unitResolver = ({ root, cliFiles, cliEager, cliClosures, graphIndex, getScan }) => {
  const unitCache = new Map();
  return (unit, captureGroups) => {
    const key = `${unit.kind}:${unit.id}`;
    if (unitCache.has(key)) return unitCache.get(key);
    const relEntry = unit.kind === 'capture' ? `${CAPTURE_DIR}/${captureGroups[unit.id]}` : unit.id;
    const entry = path.resolve(root, relEntry);
    const closure = resolveModuleClosure(graphIndex, entry);
    const { eager } = closure;
    const relFiles = new Set(unit.kind === 'capture' ? [`${CAPTURE_DIR}/captureGroups.json`] : []);
    const dataRoots = new Set();
    const descendants =
      unit.kind === 'engine' && descendantScope(root, graphIndex.modules, eager, relEntry);
    if (descendants === 'wire') dataRoots.add(workerRoot);
    const initial = closure.hasDynamicSpecifier || descendants === 'unknown';
    const scan = scanDependencies({ root, getScan, closure, relFiles, dataRoots }, initial);
    const fixtures = [...relFiles].filter((file) => file.includes('/tests/'));
    let always = scan.always;
    if (scan.spawnsCli) {
      cliFiles.forEach((f) => relFiles.add(f));
      cliEager.forEach((f) => eager.add(f));
      CLI_ROOTS.forEach((r) => dataRoots.add(r));
      always ||= cliClosures.some((closure) => closure.hasDynamicSpecifier);
    }
    const opaqueReads =
      closure.opaqueReads || (scan.spawnsCli && cliClosures.some((item) => item.opaqueReads));
    unitCache.set(key, {
      entry,
      files: relFiles,
      dataRoots,
      always,
      eager,
      fixtures,
      opaqueReads,
      descendants,
    });
    return unitCache.get(key);
  };
};

export const buildTestClosureIndex = (
  root = ROOT,
  baseSources = new Map(),
  overlay = new Map(),
) => {
  const cfg = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  if (cfg.error) throw new Error('Cannot read module configuration');
  const compilerOptions = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root).options;
  const dirs = ['packages', 'apps', 'scripts'].map((d) => path.join(root, d));
  const graphIndex = loadModuleClosureIndex(dirs, root, compilerOptions, overlay);
  const { sources } = graphIndex;
  const loadModule = (fromFile, specifier) => {
    const target = graphIndex.resolveSource(fromFile, specifier);
    const source = sources.get(target);
    return source === undefined ? null : { file: target, source };
  };
  const scanCache = new Map();
  const getScan = (abs) => {
    if (!sources.has(abs)) return null;
    if (!scanCache.has(abs))
      scanCache.set(abs, scanRuntimeReads(abs, sources.get(abs), root, loadModule));
    return scanCache.get(abs);
  };
  const cliEntries = [
    ...CLI_ENTRIES.map((rel) => path.resolve(root, rel)),
    ...CLI_BUILD_HELPERS.map((rel) => path.resolve(root, rel)).filter((abs) =>
      graphIndex.modules.has(abs),
    ),
  ];
  const cliClosures = cliEntries.map((entry) => resolveModuleClosure(graphIndex, entry));
  const cliFiles = new Set(
    cliClosures.flatMap(({ files }) =>
      [...files].map((file) => toRepoRel(file, root)).filter(Boolean),
    ),
  );
  const cliEager = cliClosures.flatMap(({ eager }) => [...eager]);
  const resolveUnit = unitResolver({
    root,
    cliFiles,
    cliEager,
    cliClosures,
    graphIndex,
    getScan,
  });
  const affectedEffects = (files) =>
    baseSources &&
    affectedEffectfulModules(
      graphIndex,
      files.map((file) => path.resolve(root, file)),
      baseSources,
    );
  return {
    graphIndex,
    root,
    cliFiles,
    unresolved: new Set(
      [...graphIndex.modules]
        .filter(([, m]) => m.unresolved)
        .map(([file]) => toRepoRel(file, root)),
    ),
    packageEntries: readWorkspaceEntries(root),
    resolveUnit,
    affectedEffects,
  };
};

// The test entry is the workload. Only initialization of its dependencies can
// require selection independently of an export read.
export const findAffectedEffect = (effects, entry, loaded) => {
  for (const file of effects) {
    if (file !== entry && loaded.has(file)) return file;
  }
  return undefined;
};

const counts = () => ({ engine: 0, cli: 0, capture: 0 });
const unitKey = (unit) => unit.kind + ':' + unit.id;

const selection = (units, reasons, alwaysCounts = counts()) => {
  const totalByKind = counts();
  const selectedByKind = counts();
  const selectedUnits = units.filter((unit) => {
    totalByKind[unit.kind]++;
    if (!reasons.has(unitKey(unit))) return false;
    selectedByKind[unit.kind]++;
    return true;
  });
  return {
    totalByKind,
    selectedByKind,
    selectedUnits,
    alwaysCounts,
    reasons: Object.fromEntries([...reasons].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
};

// A test imports implementations through named barrels and helper fixtures.
// Walk callers only until a tested boundary is reached. In particular the
// entire bundled CLI is not a reader of every engine export.
export const implementation = /^(?:packages\/[^/]+|apps\/cli)\/src\/.*\.[cm]?[jt]sx?$/;
const boundaryCache = new WeakMap();
const boundaryIndex = (index, units, groups) => {
  const cached = boundaryCache.get(index);
  if (cached?.units === units && cached.groups === groups) return cached;
  const { graphIndex, root } = index;
  const users = new Map();
  for (const unit of units) {
    const info = index.resolveUnit(unit, groups);
    for (const file of info.fixtures) {
      const abs = path.resolve(root, file);
      if (!users.has(abs)) users.set(abs, new Set());
      users.get(abs).add(unitKey(unit));
    }
  }
  const reverse = indexConsumers(graphIndex);
  const boundaries = { users, reverse, root, units, groups };
  boundaryCache.set(index, boundaries);
  return boundaries;
};

const nearestReaders = ({ users, reverse, root }, target) => {
  const readers = new Set();
  const seen = new Set([target]);
  let frontier = [target];
  // Finish both the leaf and its immediate consumers even if a leaf test
  // exists. Search deeper only when neither level has a contract.
  for (let depth = 0; frontier.length && (depth < 2 || !readers.size); depth++) {
    const next = [];
    for (const file of frontier) {
      for (const { file: caller } of reverse.get(file) ?? []) {
        if (seen.has(caller)) continue;
        seen.add(caller);
        if (users.has(caller)) users.get(caller).forEach((key) => readers.add(key));
        else if (implementation.test(toRepoRel(caller, root))) next.push(caller);
      }
    }
    frontier = next;
  }
  return readers;
};
const directReaders = (units, groups, index, files) => {
  const inputs = files.filter((f) => implementation.test(f));
  const readers = new Map();
  if (!inputs.length) return readers;
  const boundaries = boundaryIndex(index, units, groups);
  for (const file of inputs) {
    const target = path.resolve(index.root, file);
    const found = nearestReaders(boundaries, target);
    if (!found.size && index.graphIndex.modules.has(target))
      throw new Error('No proven test boundary for ' + file);
    readers.set(file, found);
  }
  return readers;
};

const affectedInputs = (normalized, index, readers) => {
  const effective = new Set(normalized);
  for (const [pkg, entries] of index.packageEntries) {
    if (effective.has(pkg + '/package.json')) entries.forEach((entry) => effective.add(entry));
  }
  const shared = effective.size && normalized.some((file) => file.startsWith('scripts/tests/'));
  return {
    root: index.root,
    readers,
    effective: [...effective].sort(),
    normalized,
    effects: index.affectedEffects(normalized),
    engine: shared || effective.has('packages/engine-core/run.js'),
    cli:
      shared ||
      normalized.some((file) => /^apps\/cli\/(?:run\.js|build\.js|package\.json)$/.test(file)),
    testOnly: normalized.every((file) => file.endsWith('.test.ts')),
  };
};

const reasonFor = (unit, info, inputs) => {
  const { effective, normalized, effects, readers } = inputs;
  if (unit.kind === 'engine' ? inputs.engine : inputs.cli) return 'shared test harness';
  const dependency = effective.find((file) =>
    readers.has(file) && !info.opaqueReads
      ? readers.get(file).has(unitKey(unit))
      : info.files.has(file),
  );
  if (dependency) return dependency;
  if (effects === null) return 'unresolved side effects';
  const effect = findAffectedEffect(effects, info.entry, info.eager);
  if (effect) return 'transitive initialization of ' + toRepoRel(effect, inputs.root);
  const data = normalized.find((file) =>
    [...info.dataRoots].some((root) => file === root || file.startsWith(root + '/')),
  );
  if (data) return data;
  return info.always && !inputs.testOnly ? 'dynamic dependency' : null;
};

const unionSelections = (units, changedFiles, captureGroups, indexes) => {
  if (indexes.length !== 2) throw new Error('Missing revision graph');
  const reasons = new Map();
  const results = indexes.map((index) =>
    selectRevision(
      units,
      changedFiles,
      captureGroups,
      index,
      directReaders(units, captureGroups, index, changedFiles),
    ),
  );
  for (const [i, result] of results.entries()) {
    for (const [key, value] of Object.entries(result.reasons)) {
      if (!reasons.has(key)) reasons.set(key, (i ? 'base ' : 'head ') + value);
    }
  }
  for (const result of results)
    for (const [kind, cap] of Object.entries(ALWAYS_UNIT_BUDGET))
      if (result.alwaysCounts[kind] > cap)
        throw new Error('Unbounded ' + kind + ' dependencies exceed ' + cap);
  return selection(units, reasons, results[0].alwaysCounts);
};

// Revision-bound plans use the nearest contracts from both graphs. A
// standalone runtime trace must still audit the entire conservative closure.
export const selectTestUnits = (units, changedFiles, captureGroups, closureIndex) => {
  if (!changedFiles)
    return selection(units, new Map(units.map((unit) => [unitKey(unit), 'full scope'])));
  if (!changedFiles.length) return selection(units, new Map());
  const files = changedFiles.map(normRel).sort();
  if (Array.isArray(closureIndex))
    return unionSelections(units, files, captureGroups, closureIndex);
  return selectRevision(
    units,
    files,
    captureGroups,
    closureIndex ?? buildTestClosureIndex(),
    new Map(),
  );
};

const selectRevision = (units, files, captureGroups, index, readers) => {
  const inputs = affectedInputs(files, index, readers);
  const reasons = new Map();
  const alwaysCounts = counts();
  for (const unit of units) {
    const info = index.resolveUnit(unit, captureGroups);
    if (info.always) alwaysCounts[unit.kind]++;
    const reason = reasonFor(unit, info, inputs);
    if (reason) reasons.set(unitKey(unit), reason);
  }
  return selection(units, reasons, alwaysCounts);
};
