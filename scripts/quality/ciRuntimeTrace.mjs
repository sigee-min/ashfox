import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import preload from './ciRuntimeTracePreload.cjs';
import { buildTestClosureIndex, selectTestUnits } from './ciTestClosure.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRELOAD = preload.PRELOAD_PATH;
const ENGINE_RUNNER = path.join(ROOT, 'packages/engine-core/run.js');
const ENGINE_SRC_DIR = path.join(ROOT, 'packages/engine-core/src');

const engineEnvironment = () => ({
  ...process.env,
  ASHFOX_ENGINE_TEST_DIR: '',
  ASHFOX_ENGINE_WORKER: '',
  ASHFOX_TEST_FILES: '',
  ASHFOX_TEST_SHARD: '',
});

const collectEngineSources = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectEngineSources(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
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
      const prev = units[rec.unit] ?? { loaded: [], reads: [], unattributable: false };
      const loadedSet = new Set([...prev.loaded, ...rec.loaded]);
      const readSet = new Set([
        ...prev.reads.map(([m, e]) => `${m}\0${e}`),
        ...rec.reads.map(([m, e]) => `${m}\0${e}`),
      ]);
      units[rec.unit] = {
        loaded: [...loadedSet].sort(),
        reads: [...readSet].sort().map((pair) => pair.split('\0')),
        unattributable: prev.unattributable || Boolean(rec.unattributable),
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

const buildUnitTraceIndex = (trace) => {
  const index = new Map();
  for (const [unitId, rec] of Object.entries(trace.units)) {
    const readModules = new Set(rec.reads.map(([mod]) => mod));
    const loadedSet = new Set(rec.loaded);
    index.set(unitId, { readModules, loadedSet, unattributable: Boolean(rec.unattributable) });
  }
  return index;
};

const validateSourceFiles = (sourceFiles, closureIndex, unitObjects, traceIndex) => {
  const exportReadViolations = [];
  const effectfulLoadViolations = [];
  const files = [];

  for (const file of sourceFiles) {
    const previousViolations = exportReadViolations.length + effectfulLoadViolations.length;
    const selection = selectTestUnits(unitObjects, [file], {}, closureIndex);
    const selected = new Set(selection.selectedUnits.map((u) => u.id));
    const affectedAbs = closureIndex.affectedEffects([file]) ?? new Set();
    const affectedRel = [...affectedAbs].map((abs) => path.relative(ROOT, abs).replace(/\\/g, '/'));
    for (const [unitId, info] of traceIndex) {
      if (selected.has(unitId)) continue;
      if (info.readModules.has(file) || (info.unattributable && info.loadedSet.has(file))) {
        exportReadViolations.push({ file, unit: unitId });
      }
      const effectfulModule = affectedRel.find((effect) => info.loadedSet.has(effect));
      if (effectfulModule) {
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

const validateRuntimeTrace = (trace, traceSha256, expectedUnits) => {
  const { headSha, shard, runnerExitCode } = trace;
  const unitObjects = expectedUnits.map((id) => ({
    kind: 'engine',
    id,
    cost: 1,
    exclusive: false,
  }));
  const closureIndex = buildTestClosureIndex(ROOT, new Map());
  const traceIndex = buildUnitTraceIndex(trace);
  const { files, exportReadViolations, effectfulLoadViolations } = validateSourceFiles(
    collectEngineSources(ENGINE_SRC_DIR),
    closureIndex,
    unitObjects,
    traceIndex,
  );
  const untraceableUnits = expectedUnits.filter((id) => !traceIndex.has(id));
  const expectedIds = new Set(expectedUnits);
  const unexpectedUnits = [...traceIndex.keys()].filter((id) => !expectedIds.has(id)).sort();
  const unattributableUnits = Object.keys(trace.units).filter(
    (id) => trace.units[id].unattributable,
  );
  const descendantUnits = unitObjects.filter(({ id }) => trace.units[id]?.descendantActivity);
  const descendantFallbackViolations = descendantUnits
    .filter((unit) => !closureIndex.resolveUnit(unit, {}).always)
    .map(({ id }) => id);
  return {
    schemaVersion: 1,
    shard,
    headSha,
    traceSha256,
    runnerExitCode,
    filesChecked: files.length,
    files,
    unitsExpected: expectedUnits.length,
    unitsTraced: Object.keys(trace.units).length,
    untraceableUnits,
    unexpectedUnits,
    unattributableUnits,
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
    const existingOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
    const res = spawnSync(process.execPath, [ENGINE_RUNNER], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...engineEnvironment(),
        NODE_OPTIONS: `${existingOpts}--require ${PRELOAD}`,
        ASHFOX_RUNTIME_TRACE_DIR: traceDir,
        ASHFOX_FIXTURE_CACHE_DIR: fixtureDir,
        ASHFOX_TEST_FILES: listFile,
      },
    });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
    const units = readTraceUnits(traceDir);
    const trace = {
      schemaVersion: 1,
      shard,
      headSha,
      nodeVersion: process.version,
      runnerExitCode: res.status ?? 1,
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
  return validateRuntimeTrace(trace, traceSha256, listEngineUnits(trace.shard));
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
  console.log(
    `Runtime trace validation: shard=${validation.shard} sha256=${validation.traceSha256} ` +
      `filesChecked=${validation.filesChecked} units=${validation.unitsTraced}/${validation.unitsExpected} ` +
      `untraceable=${validation.untraceableUnits.length} unexpected=${validation.unexpectedUnits.length} ` +
      `unattributable=${validation.unattributableUnits.length} ` +
      `descendantFallbackViolations=${validation.descendantFallbackViolations.length} ` +
      `exportReadViolations=${validation.exportReadViolations.length} ` +
      `effectfulLoadViolations=${validation.effectfulLoadViolations.length} ok=${validation.ok}`,
  );
  if (!validation.ok) process.exitCode = 1;
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
