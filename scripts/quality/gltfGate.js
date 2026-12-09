'use strict';

/**
 * glTF validity gate for the product oracle: every `.glb` the oracle builds,
 * including GLBs inside `.zip` pack artifacts, is run through the Khronos glTF
 * validator before any digest is compared or sealed, so a reseal can never
 * bless spec-invalid output. Errors and warnings both fail unless listed in
 * KNOWN_ISSUES with their exact count; a known issue whose count changes (worse
 * or fixed) also fails so the list is tightened in the same change.
 */
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { unzipSync } = require('fflate');
const { compareText } = require('../shared');

/**
 * Spec violations present in current products, each `{ path, code, count, finding }` with
 * its exact count and owning finding. Empty: every built GLB validates clean.
 */
const KNOWN_ISSUES = Object.freeze([]);

const SEVERITY = Object.freeze({ 0: 'error', 1: 'warning' });

const resolveSibling = (glbPath, uri) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(glbPath), decodeURIComponent(uri)));

/** Expands `.zip` artifacts into `<zip>!/<entry>` files so packed GLBs are validated too. */
const expandArtifacts = (artifacts) =>
  artifacts.flatMap((file) =>
    file.path.endsWith('.zip')
      ? Object.entries(unzipSync(file.bytes))
          .filter(([name]) => !name.endsWith('/'))
          .map(([name, bytes]) => ({ path: `${file.path}!/${name}`, bytes }))
      : [file],
  );

/** Lists every GLB path the gate validates, packed entries included. */
const listGlbPaths = (artifacts) =>
  expandArtifacts(artifacts)
    .map((file) => file.path)
    .filter((file) => file.endsWith('.glb'));

const groupMessages = (glbPath, messages) => {
  const grouped = new Map();
  for (const message of messages) {
    const severity = SEVERITY[message.severity];
    if (!severity) continue;
    const key = `${severity}:${message.code}`;
    const row = grouped.get(key);
    if (row) row.count += 1;
    else
      grouped.set(key, {
        path: glbPath,
        code: message.code,
        severity,
        count: 1,
        sample: `${message.pointer ?? ''} ${message.message}`.trim(),
      });
  }
  return [...grouped.values()];
};

const runWorkerLoop = () => {
  const validator = require('gltf-validator');
  const byPath = new Map(workerData.externalEntries);
  parentPort.on('message', async (msg) => {
    try {
      const report = await validator.validateBytes(msg.bytes, {
        uri: msg.path,
        maxIssues: 0,
        externalResourceFunction: async (uri) => {
          const target = resolveSibling(msg.path, uri);
          if (!byPath.has(target)) throw new Error(`missing external resource ${target}`);
          return byPath.get(target);
        },
      });
      parentPort.postMessage({
        ok: true,
        rows: groupMessages(msg.path, report.issues.messages),
      });
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        error: error instanceof Error ? error.stack || error.message : String(error),
      });
    }
  });
};

if (!isMainThread && workerData && workerData.ashfoxGltfWorker === true) {
  runWorkerLoop();
}

const validateWithWorkers = async (glbs, externalEntries, workerCount) => {
  const queue = [...glbs];
  const rows = [];
  const workers = Array.from(
    { length: Math.min(workerCount, glbs.length) },
    () =>
      new Worker(__filename, {
        workerData: { ashfoxGltfWorker: true, externalEntries },
      }),
  );
  const runWorker = (worker) =>
    new Promise((resolve, reject) => {
      const dispatch = () => {
        if (queue.length === 0) {
          resolve();
          return;
        }
        const file = queue.shift();
        worker.postMessage({ path: file.path, bytes: file.bytes });
      };
      worker.on('message', (msg) => {
        if (!msg.ok) {
          reject(new Error(msg.error));
          return;
        }
        rows.push(...msg.rows);
        dispatch();
      });
      worker.once('error', reject);
      dispatch();
    });
  try {
    await Promise.all(workers.map(runWorker));
  } finally {
    await Promise.allSettled(workers.map((w) => w.terminate()));
  }
  return rows;
};

/** Validates every GLB artifact; returns sorted `{ path, code, severity, count, sample }` rows. */
/**
 * Round-robin partition of the sorted GLB paths for `{ index, total }`; the union of
 * shards 1..total is every GLB exactly once. No shard selects every GLB.
 */
const selectGlbShard = (glbPaths, shard) => {
  const sorted = [...new Set(glbPaths)].sort(compareText);
  if (!shard) return new Set(sorted);
  return new Set(sorted.filter((_, index) => index % shard.total === shard.index - 1));
};

/** Validates every GLB, or only the GLB paths in `only` when that set is given. */
const validateGlbArtifacts = async (artifacts, validator, only) => {
  const files = expandArtifacts(artifacts);
  const glbs = files.filter((item) => item.path.endsWith('.glb') && (!only || only.has(item.path)));
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2;
  const workerCount = Math.max(1, Math.min(8, cpus));
  if (!validator && glbs.length > 1 && workerCount > 1) {
    const externalEntries = files
      .filter((item) => !item.path.endsWith('.glb'))
      .map((file) => [file.path, file.bytes]);
    const rows = await validateWithWorkers(glbs, externalEntries, workerCount);
    return rows.sort((a, b) => compareText(a.path, b.path) || compareText(a.code, b.code));
  }
  const activeValidator = validator || require('gltf-validator');
  const byPath = new Map(files.map((file) => [file.path, file.bytes]));
  const rows = [];
  for (const file of glbs) {
    const report = await activeValidator.validateBytes(file.bytes, {
      uri: file.path,
      maxIssues: 0,
      externalResourceFunction: async (uri) => {
        const target = resolveSibling(file.path, uri);
        if (!byPath.has(target)) throw new Error(`missing external resource ${target}`);
        return byPath.get(target);
      },
    });
    rows.push(...groupMessages(file.path, report.issues.messages));
  }
  return rows.sort((a, b) => compareText(a.path, b.path) || compareText(a.code, b.code));
};

/** Splits validator rows against the known-issue list into failures and drifted entries. */
const gateIssues = (rows, known = KNOWN_ISSUES) => {
  const match = (row, item) => item.path === row.path && item.code === row.code;
  const failures = rows.filter((row) => !known.some((item) => match(row, item)));
  const stale = known
    .map((item) => ({ ...item, observed: rows.find((row) => match(row, item))?.count ?? 0 }))
    .filter((item) => item.observed !== item.count);
  return { failures, stale };
};

const formatGateReport = ({ failures, stale }) => [
  ...failures.map(
    (row) => `${row.path}: ${row.severity} ${row.code} x${row.count} (${row.sample})`,
  ),
  ...stale.map(
    (item) =>
      `${item.path}: known issue ${item.code} (finding ${item.finding}) expected ` +
      `x${item.count}, observed x${item.observed}; ` +
      (item.observed > item.count ? 'the defect grew' : 'tighten or remove the KNOWN_ISSUES entry'),
  ),
];

module.exports = Object.freeze({
  KNOWN_ISSUES,
  formatGateReport,
  gateIssues,
  listGlbPaths,
  selectGlbShard,
  validateGlbArtifacts,
});
