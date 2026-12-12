import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { normRel, toRepoRel, scanRuntimeReads } from './ciRuntimeReads.mjs';

const require = createRequire(import.meta.url);
const {
  affectedEffectfulModules,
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
  'docs',
  'library/std',
  'library/sdk',
  'showcase/assets/models/red_fox.ashfox',
  'showcase/assets/module/fox/fox_fur.ashfox',
  'showcase/assets/models/wall_lantern.ashfox',
  'showcase/assets/sprites/iron_sword.ashfox',
  'showcase/assets/sounds/claw_hit.ashfox',
  'showcase/assets/structures/blacksmith.ashfox',
];
export const ALWAYS_UNIT_BUDGET = Object.freeze({
  // Includes engine units whose dependencies can launch untraced descendants.
  engine: 23,
  cli: 73,
  capture: 16,
});
// Only changed paths can have a different base AST. The merge base matches the classifier's three-dot diff.
const readChangedBaseSources = (
  root,
  files,
  baseRef = process.env.ASHFOX_CI_BASE_SHA ?? (process.env.GITHUB_ACTIONS ? '' : 'HEAD'),
) => {
  const candidates = (files ?? []).filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  if (!candidates.length) return new Map();
  if (baseRef !== 'HEAD' && !/^[a-f0-9]{40,64}$/i.test(baseRef ?? '')) return null;
  const run = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
    });
  try {
    const base = run(['merge-base', baseRef, 'HEAD']).trim();
    const present = run(['ls-tree', '-r', '--name-only', '-z', base, '--', ...candidates])
      .split('\0')
      .filter(Boolean);
    return new Map(
      present.map((file) => [path.resolve(root, file), run(['show', `${base}:${file}`])]),
    );
  } catch {
    return null;
  }
};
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

const hasDescendantLauncher = (modules, eager) => {
  for (const file of eager) {
    if (modules.get(file)?.canLaunchDescendant) return true;
  }
  return false;
};

export const buildTestClosureIndex = (root = ROOT, baseSources = new Map()) => {
  const cfg = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  const compilerOptions = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root).options;
  const dirs = [
    'packages',
    'apps/cli',
    'library/sdk',
    'scripts/shared',
    'scripts/tests',
    'scripts/release',
    'scripts/quality/manifest',
  ].map((d) => path.join(root, d));
  const graphIndex = loadModuleClosureIndex(dirs, root, compilerOptions);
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
  const unitCache = new Map();
  const resolveUnit = (unit, captureGroups) => {
    const key = `${unit.kind}:${unit.id}`;
    if (unitCache.has(key)) return unitCache.get(key);
    const relEntry = unit.kind === 'capture' ? `${CAPTURE_DIR}/${captureGroups[unit.id]}` : unit.id;
    const entry = path.resolve(root, relEntry);
    const closure = resolveModuleClosure(graphIndex, entry);
    const { eager } = closure;
    const relFiles = new Set(unit.kind === 'capture' ? [`${CAPTURE_DIR}/captureGroups.json`] : []);
    const dataRoots = new Set();
    let spawnsCli = false;
    let always =
      closure.hasDynamicSpecifier ||
      (unit.kind === 'engine' && hasDescendantLauncher(graphIndex.modules, eager));
    for (const absDep of closure.files) {
      const rel = toRepoRel(absDep, root);
      if (!rel) continue;
      relFiles.add(rel);
      if (rel === 'packages/engine-core/src/sdk/library.ts') dataRoots.add('library/sdk');
      if (rel === 'packages/asset-build/src/node/stdlib.ts') dataRoots.add('library/std');
      const scan = /^(?:packages\/engine-core|apps\/cli)\/tests\//.test(rel)
        ? getScan(absDep)
        : null;
      if (!scan) continue;
      scan.roots.forEach((r) => dataRoots.add(r));
      spawnsCli ||= scan.spawnsCli;
      always ||= scan.always;
    }
    if (spawnsCli) {
      cliFiles.forEach((f) => relFiles.add(f));
      cliEager.forEach((f) => eager.add(f));
      CLI_ROOTS.forEach((r) => dataRoots.add(r));
      always ||= cliClosures.some((closure) => closure.hasDynamicSpecifier);
    }
    unitCache.set(key, { entry, files: relFiles, dataRoots, always, eager });
    return unitCache.get(key);
  };
  const affectedEffects = (files) =>
    baseSources &&
    affectedEffectfulModules(
      graphIndex,
      files.map((file) => path.resolve(root, file)),
      baseSources,
    );
  return {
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

export const selectTestUnits = (units, changedFiles, captureGroups, closureIndex) => {
  const startedAt = Date.now();
  closureIndex ??= buildTestClosureIndex(ROOT, readChangedBaseSources(ROOT, changedFiles));
  const alwaysCounts = { engine: 0, cli: 0, capture: 0 };
  const totalByKind = { ...alwaysCounts };
  const selectedByKind = { ...alwaysCounts };
  const selectedUnits = [];
  const normalized = (changedFiles ?? []).map(normRel);
  const effective = new Set(normalized);
  const effects = normalized.length ? closureIndex.affectedEffects(normalized) : new Set();
  for (const [pkg, entries] of closureIndex.packageEntries) {
    if (effective.has(`${pkg}/package.json`) || entries.some((entry) => effective.has(entry))) {
      entries.forEach((entry) => effective.add(entry));
    }
  }
  const allEngine = normalized.some(
    (file) => file.startsWith('scripts/tests/') || file === 'packages/engine-core/run.js',
  );
  const allCli = normalized.some(
    (file) =>
      file.startsWith('scripts/tests/') ||
      /^apps\/cli\/(?:run\.js|build\.js|package\.json)$/.test(file),
  );
  for (const unit of units) {
    totalByKind[unit.kind] += 1;
    const info = closureIndex.resolveUnit(unit, captureGroups);
    if (info.always) alwaysCounts[unit.kind] += 1;
    if (
      !normalized.length ||
      info.always ||
      (unit.kind === 'engine' ? allEngine : allCli) ||
      [...effective].some((file) => info.files.has(file)) ||
      effects === null ||
      findAffectedEffect(effects, info.entry, info.eager) ||
      normalized.some((file) =>
        [...info.dataRoots].some((root) => file === root || file.startsWith(`${root}/`)),
      )
    ) {
      selectedUnits.push(unit);
      selectedByKind[unit.kind] += 1;
    }
  }
  return {
    selectedUnits,
    alwaysCounts,
    totalByKind,
    selectedByKind,
    closureMs: Date.now() - startedAt,
  };
};
