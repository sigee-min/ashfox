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

const listEngineUnits = () =>
  JSON.parse(
    execFileSync(process.execPath, [ENGINE_RUNNER, '--list'], {
      cwd: ROOT,
      encoding: 'utf8',
    }),
  );

const mergeTraceDir = (traceDir, expectedUnits) => {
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
      };
    }
  }
  const orderedUnits = Object.fromEntries(
    Object.keys(units)
      .sort()
      .map((key) => [key, units[key]]),
  );
  return {
    schemaVersion: 1,
    nodeVersion: process.version,
    unitsExpected: expectedUnits.length,
    unitsTraced: Object.keys(orderedUnits).length,
    units: orderedUnits,
  };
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

const validateRuntimeTrace = (trace, traceSha256, runnerExitCode = 0) => {
  const expectedUnits = listEngineUnits();
  const unitObjects = expectedUnits.map((id) => ({
    kind: 'engine',
    id,
    cost: 1,
    exclusive: false,
  }));
  const closureIndex = buildTestClosureIndex(ROOT, new Map());
  const sourceFiles = collectEngineSources(ENGINE_SRC_DIR);
  const traceIndex = buildUnitTraceIndex(trace);
  const untraceableUnits = expectedUnits.filter((id) => !traceIndex.has(id));
  const unattributableUnits = Object.entries(trace.units)
    .filter(([, rec]) => rec.unattributable)
    .map(([id]) => id)
    .sort();
  const exportReadViolations = [];
  const effectfulLoadViolations = [];

  for (const file of sourceFiles) {
    const selection = selectTestUnits(unitObjects, [file], {}, closureIndex);
    const selected = new Set(selection.selectedUnits.map((u) => u.id));
    const affectedAbs = closureIndex.affectedEffects([file]) ?? new Set();
    const affectedRel = new Set(
      [...affectedAbs].map((abs) => path.relative(ROOT, abs).replace(/\\/g, '/')),
    );
    for (const [unitId, info] of traceIndex) {
      if (selected.has(unitId)) continue;
      if (info.readModules.has(file) || (info.unattributable && info.loadedSet.has(file))) {
        exportReadViolations.push({ file, unit: unitId });
      }
      for (const eff of affectedRel) {
        if (info.loadedSet.has(eff)) {
          effectfulLoadViolations.push({ file, effectfulModule: eff, unit: unitId });
          break;
        }
      }
    }
  }

  return {
    schemaVersion: 1,
    traceSha256,
    runnerExitCode,
    filesChecked: sourceFiles.length,
    unitsExpected: expectedUnits.length,
    unitsTraced: Object.keys(trace.units).length,
    untraceableUnits,
    unattributableUnits,
    exportReadViolations,
    effectfulLoadViolations,
    ok:
      runnerExitCode === 0 &&
      untraceableUnits.length === 0 &&
      exportReadViolations.length === 0 &&
      effectfulLoadViolations.length === 0,
  };
};

const runTracedEngineSuite = (outDir) => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-'));
  const traceDir = path.join(scratch, 'ndjson');
  const fixtureDir = path.join(scratch, 'fixture-cache');
  mkdirSync(traceDir, { recursive: true });
  mkdirSync(fixtureDir, { recursive: true });
  try {
    const existingOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
    const res = spawnSync(process.execPath, [ENGINE_RUNNER], {
      cwd: ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_OPTIONS: `${existingOpts}--require ${PRELOAD}`,
        ASHFOX_RUNTIME_TRACE_DIR: traceDir,
        ASHFOX_FIXTURE_CACHE_DIR: fixtureDir,
      },
    });
    const expectedUnits = listEngineUnits();
    const trace = mergeTraceDir(traceDir, expectedUnits);
    const serialized = `${JSON.stringify(trace, null, 2)}\n`;
    const traceSha256 = createHash('sha256').update(serialized).digest('hex');
    const validation = validateRuntimeTrace(trace, traceSha256, res.status ?? 1);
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

const parseArgs = (argv) => {
  const opts = { outDir: '', validateOnly: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir') opts.outDir = argv[++i] ?? '';
    else if (argv[i] === '--validate-only') opts.validateOnly = argv[++i] ?? '';
    else throw new Error(`Unexpected argument: ${argv[i]}`);
  }
  return opts;
};

const main = () => {
  const opts = parseArgs(process.argv.slice(2));
  let validation;
  if (opts.validateOnly) {
    const raw = readFileSync(opts.validateOnly, 'utf8');
    const traceSha256 = createHash('sha256').update(raw).digest('hex');
    validation = validateRuntimeTrace(JSON.parse(raw), traceSha256, 0);
  } else {
    if (!opts.outDir) throw new Error('Usage: ciRuntimeTrace.mjs --out-dir <dir>');
    validation = runTracedEngineSuite(opts.outDir);
  }
  console.log(
    `Runtime trace validation: sha256=${validation.traceSha256} ` +
      `filesChecked=${validation.filesChecked} units=${validation.unitsTraced}/${validation.unitsExpected} ` +
      `untraceable=${validation.untraceableUnits.length} unattributable=${validation.unattributableUnits.length} ` +
      `exportReadViolations=${validation.exportReadViolations.length} ` +
      `effectfulLoadViolations=${validation.effectfulLoadViolations.length} ok=${validation.ok}`,
  );
  if (!validation.ok) process.exitCode = 1;
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
