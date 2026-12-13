import { isStandard } from './ciTiers.mjs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExactPartition } from './ciAssignments.mjs';
import preload from './ciRuntimeTracePreload.cjs';
import { buildTestClosureIndex, findAffectedEffect, selectTestUnits } from './ciTestClosure.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRELOAD = preload.PRELOAD_PATH;
const ENGINE_RUNNER = path.join(ROOT, 'packages/engine-core/run.js');
const TRACE_SCHEMA_VERSION = 2;

const engineEnvironment = () => ({
  ...process.env,
  ASHFOX_ENGINE_TEST_DIR: '',
  ASHFOX_ENGINE_WORKER: '',
  ASHFOX_TEST_FILES: '',
  ASHFOX_TEST_SHARD: '',
});

const collectEngineSources = (
  root,
  dir = path.join(root, 'packages/engine-core/src'),
  out = [],
) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectEngineSources(root, full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
};

export const listEngineUnits = (shard) => {
  const args = shard ? ['--list', '--shard', shard] : ['--list'];
  return JSON.parse(
    execFileSync(process.execPath, [ENGINE_RUNNER, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: engineEnvironment(),
    }),
  );
};

const readTraceUnits = (traceDir) => {
  const units = {};
  for (const file of readdirSync(traceDir).sort()) {
    if (!file.endsWith('.ndjson')) continue;
    const lines = readFileSync(path.join(traceDir, file), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const rec = JSON.parse(line);
      const prev = units[rec.unit] ?? { loaded: [], reads: [], namespaceReads: [] };
      const loadedSet = new Set([...prev.loaded, ...rec.loaded]);
      const readSet = new Set([
        ...prev.reads.map(([m, e]) => `${m}\0${e}`),
        ...rec.reads.map(([m, e]) => `${m}\0${e}`),
      ]);
      units[rec.unit] = {
        loaded: [...loadedSet].sort(),
        reads: [...readSet].sort().map((pair) => pair.split('\0')),
        namespaceReads: [...new Set([...prev.namespaceReads, ...rec.namespaceReads])].sort(),
        descendantActivity: Boolean(prev.descendantActivity || rec.descendantActivity),
      };
    }
  }
  return Object.fromEntries(
    Object.keys(units)
      .sort()
      .map((key) => [key, units[key]]),
  );
};

const collectExportReads = (rec) => {
  const reads = new Map();
  for (const [file, name] of rec.reads) {
    if (!reads.has(file)) reads.set(file, new Set());
    reads.get(file).add(name);
  }
  // An enumeration makes every loaded module a possible source of reads.
  if (rec.namespaceReads.length) {
    for (const file of [...rec.namespaceReads, ...rec.loaded]) {
      if (!reads.has(file)) reads.set(file, new Set(['*']));
    }
  }
  return reads;
};

const buildUnitTraceIndex = (trace, root) => {
  const index = new Map();
  for (const [unitId, rec] of Object.entries(trace.units)) {
    const reads = collectExportReads(rec);
    const loadedSet = new Set(rec.loaded.map((file) => path.resolve(root, file)));
    index.set(unitId, { entry: path.resolve(root, unitId), reads, loadedSet });
  }
  return index;
};

const validateSourceFiles = (root, closureIndex, unitObjects, traceIndex) => {
  const exportReadViolations = [];
  const effectfulLoadViolations = [];
  const files = [];

  for (const file of collectEngineSources(root)) {
    const previousViolations = exportReadViolations.length + effectfulLoadViolations.length;
    const selection = selectTestUnits(unitObjects, [file], {}, closureIndex);
    const selected = new Set(selection.selectedUnits.map((u) => u.id));
    const effects = closureIndex.affectedEffects([file]);
    for (const [unitId, { entry, reads, loadedSet }] of traceIndex) {
      if (selected.has(unitId)) continue;
      for (const name of reads.get(file) ?? []) {
        exportReadViolations.push({ file, unit: unitId, export: name });
      }
      const effect = findAffectedEffect(effects, entry, loadedSet);
      if (effect) {
        const effectfulModule = path.relative(root, effect).replace(/\\/g, '/');
        effectfulLoadViolations.push({ file, effectfulModule, unit: unitId });
      }
    }
    files.push({
      file,
      unitsSelected: selected.size,
      ok: previousViolations === exportReadViolations.length + effectfulLoadViolations.length,
    });
  }
  return { files, exportReadViolations, effectfulLoadViolations };
};

export const validateRuntimeTrace = (trace, traceSha256, expectedUnits, root = ROOT) => {
  if (trace.schemaVersion !== TRACE_SCHEMA_VERSION) {
    throw new Error(`Runtime trace must use schema version ${TRACE_SCHEMA_VERSION}.`);
  }
  const { headSha, shard, runnerExitCode } = trace;
  const unitObjects = expectedUnits.map((id) => ({
    kind: 'engine',
    id,
    cost: 1,
    exclusive: false,
  }));
  const closureIndex = buildTestClosureIndex(root);
  const traceIndex = buildUnitTraceIndex(trace, root);
  const { files, exportReadViolations, effectfulLoadViolations } = validateSourceFiles(
    root,
    closureIndex,
    unitObjects,
    traceIndex,
  );
  const untraceableUnits = expectedUnits.filter((id) => !traceIndex.has(id));
  const expectedIds = new Set(expectedUnits);
  const unexpectedUnits = [...traceIndex.keys()].filter((id) => !expectedIds.has(id)).sort();
  const namespaceReadUnits = Object.keys(trace.units).filter(
    (id) => trace.units[id].namespaceReads.length > 0,
  );
  const descendantUnits = unitObjects.filter(({ id }) => trace.units[id]?.descendantActivity);
  const descendantFallbackViolations = descendantUnits
    .filter((unit) => {
      const { always, descendants } = closureIndex.resolveUnit(unit, {});
      return !always && descendants !== 'wire';
    })
    .map(({ id }) => id);
  return {
    schemaVersion: TRACE_SCHEMA_VERSION,
    shard,
    headSha,
    mergeSha: trace.mergeSha,
    prHeadSha: trace.prHeadSha,
    traceSha256,
    runnerExitCode,
    filesChecked: files.length,
    files,
    unitsExpected: expectedUnits.length,
    unitsTraced: Object.keys(trace.units).length,
    untraceableUnits,
    unexpectedUnits,
    namespaceReadUnits,
    descendantUnits: descendantUnits.map(({ id }) => id),
    descendantFallbackViolations,
    exportReadViolations,
    effectfulLoadViolations,
    ok:
      runnerExitCode === 0 &&
      untraceableUnits.length === 0 &&
      unexpectedUnits.length === 0 &&
      descendantFallbackViolations.length === 0 &&
      exportReadViolations.length === 0 &&
      effectfulLoadViolations.length === 0,
  };
};

// Standalone capture has no CI test plan. Feed its exact unit
// list to the same installer, then apply the exported environment to the runner.
export const prepareTraceEnvironment = (root, scratch, expectedUnits, env) => {
  if (env.GITHUB_ACTIONS !== 'true') return env;
  const planDir = path.join(scratch, 'ci-plan');
  const envFile = path.join(scratch, 'native-env');
  const pathFile = path.join(scratch, 'native-path');
  mkdirSync(planDir);
  writeFileSync(
    path.join(planDir, 'test-plan.json'),
    JSON.stringify({
      jobs: [{ engine: expectedUnits }],
    }),
  );
  for (const file of [envFile, pathFile]) writeFileSync(file, '');
  execFileSync('bash', [path.join(root, '.github/scripts/native-wire.sh'), '1'], {
    cwd: scratch,
    stdio: 'inherit',
    env: { ...env, GITHUB_ENV: envFile, GITHUB_PATH: pathFile },
  });
  const lines = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const nativeEnv = Object.fromEntries(
    lines(envFile).map((line) => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );
  const nativePath = lines(pathFile).reverse();
  return { ...env, ...nativeEnv, PATH: [...nativePath, env.PATH].join(path.delimiter) };
};

const writeTrace = (outDir, traceDir, shard, expectedUnits, runnerExitCode, metadata) => {
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim();
  if (metadata.prHeadSha && headSha !== metadata.prHeadSha)
    throw new Error('Runtime trace checkout differs from PR head SHA');
  const units = readTraceUnits(traceDir);
  const trace = {
    schemaVersion: TRACE_SCHEMA_VERSION,
    shard,
    headSha,
    nodeVersion: process.version,
    runnerExitCode,
    ...metadata,
    unitsExpected: expectedUnits.length,
    unitsTraced: Object.keys(units).length,
    units,
  };
  const serialized = `${JSON.stringify(trace, null, 2)}\n`;
  const traceSha256 = createHash('sha256').update(serialized).digest('hex');
  const validation = validateRuntimeTrace(trace, traceSha256, expectedUnits);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'runtime-trace.json'), serialized);
  writeFileSync(
    path.join(outDir, 'runtime-trace-validation.json'),
    `${JSON.stringify(validation, null, 2)}\n`,
  );
  return validation;
};

const plannedUnits = (shard, engineShards) => {
  assertExactPartition('runtime trace', listEngineUnits().filter(isStandard), engineShards);
  const index = engineShards.findIndex((_, i) => shard === `${i + 1}/${engineShards.length}`);
  if (!engineShards[index]?.length)
    throw new Error(`Empty or invalid runtime trace shard ${shard}`);
  return engineShards[index];
};

const traceEnvironment = (traceDir) => ({
  NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${PRELOAD}"`].filter(Boolean).join(' '),
  ASHFOX_RUNTIME_TRACE_DIR: traceDir,
});

// Capture exactly the engine files in the timing-weighted plan. The standalone
// runner's --shard partition can differ, so retain the partition for replay.
export const startJobTrace = (jobs, job, phases, outDir, prHeadSha) => {
  const engineShards = jobs.map(({ engine }) => engine);
  const shard = `${job}/${jobs.length}`;
  const expected = plannedUnits(shard, engineShards);
  const engine = phases.find((phase) => phase.files === expected);
  if (!engine) throw new Error('Missing engine phase for runtime trace');
  const traceDir = mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-'));
  Object.assign(engine.env, traceEnvironment(traceDir));
  return (results) => {
    try {
      const result = results.find(({ slot }) => slot === engine.slot);
      const mergeSha = process.env.GITHUB_SHA;
      const validation = writeTrace(outDir, traceDir, shard, expected, result?.exitCode ?? 1, {
        mergeSha,
        prHeadSha,
        engineShards,
      });
      reportValidation(validation);
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  };
};

const captureRuntimeTrace = (outDir, shard) => {
  const expectedUnits = listEngineUnits(shard);
  const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-'));
  const traceDir = path.join(scratch, 'ndjson');
  const fixtureDir = path.join(scratch, 'fixture-cache');
  const listFile = path.join(scratch, 'units.json');
  try {
    mkdirSync(traceDir);
    mkdirSync(fixtureDir);
    writeFileSync(listFile, JSON.stringify(expectedUnits));
    const env = prepareTraceEnvironment(ROOT, scratch, expectedUnits, engineEnvironment());
    const res = spawnSync(process.execPath, [ENGINE_RUNNER], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...env,
        ...traceEnvironment(traceDir),
        ASHFOX_FIXTURE_CACHE_DIR: fixtureDir,
        ASHFOX_TEST_FILES: listFile,
      },
    });
    return writeTrace(outDir, traceDir, shard, expectedUnits, res.status ?? 1, {});
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const revalidateRuntimeTrace = (file) => {
  const raw = readFileSync(file, 'utf8');
  const trace = JSON.parse(raw);
  if (typeof trace.shard !== 'string' || !trace.shard) {
    throw new Error('Runtime trace must identify its engine shard.');
  }
  const traceSha256 = createHash('sha256').update(raw).digest('hex');
  const expected = trace.engineShards
    ? plannedUnits(trace.shard, trace.engineShards)
    : listEngineUnits(trace.shard);
  return validateRuntimeTrace(trace, traceSha256, expected);
};

const main = () => {
  const [mode, value, outOption, outDir, ...extra] = process.argv.slice(2);
  let validation;
  if (mode === '--validate-only' && value && outOption === undefined) {
    validation = revalidateRuntimeTrace(value);
  } else if (mode === '--shard' && value && outOption === '--out-dir' && outDir && !extra.length) {
    validation = captureRuntimeTrace(outDir, value);
  } else {
    throw new Error(
      'Usage: ciRuntimeTrace.mjs --shard <index/total> --out-dir <dir> | --validate-only <file>',
    );
  }
  reportValidation(validation);
};

const reportValidation = (validation) => {
  if (validation.mergeSha)
    console.log(`Runtime trace mergeSha=${validation.mergeSha} prHeadSha=${validation.prHeadSha}`);
  console.log(
    `Runtime trace validation: shard=${validation.shard} sha256=${validation.traceSha256} ` +
      `filesChecked=${validation.filesChecked} units=${validation.unitsTraced}/${validation.unitsExpected} ` +
      `untraceable=${validation.untraceableUnits.length} unexpected=${validation.unexpectedUnits.length} ` +
      `namespaceReadUnits=${validation.namespaceReadUnits.length} ` +
      `descendantFallbackViolations=${validation.descendantFallbackViolations.length} ` +
      `exportReadViolations=${validation.exportReadViolations.length} ` +
      `effectfulLoadViolations=${validation.effectfulLoadViolations.length} ok=${validation.ok}`,
  );
  for (const violation of validation.exportReadViolations)
    console.error('Export read violation', JSON.stringify(violation));
  for (const violation of validation.effectfulLoadViolations)
    console.error('Effectful load violation', JSON.stringify(violation));
  for (const unit of validation.descendantFallbackViolations)
    console.error('Descendant fallback violation', unit);
  if (!validation.ok) process.exitCode = 1;
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
