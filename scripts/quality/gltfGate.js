'use strict';

/**
 * glTF validity gate for the product oracle: every `.glb` the oracle builds,
 * including GLBs inside `.zip` pack artifacts, is run through the Khronos glTF
 * validator before any digest is compared or sealed. Errors and warnings both fail.
 */
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { unzipSync } = require('fflate');
const { compareText } = require('../shared');

const SEVERITY = Object.freeze({ 0: 'error', 1: 'warning' });

const resolveSibling = (glbPath, uri) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(glbPath), decodeURIComponent(uri)));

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

const validateOne = async (validator, byPath, file) => {
  const report = await validator.validateBytes(file.bytes, {
    uri: file.path,
    maxIssues: 0,
    externalResourceFunction: async (uri) => {
      const target = resolveSibling(file.path, uri);
      if (!byPath.has(target)) throw new Error(`missing external resource ${target}`);
      return byPath.get(target);
    },
  });
  return groupMessages(file.path, report.issues.messages);
};

if (!isMainThread && workerData && workerData.ashfoxGltfWorker === true) {
  const validator = require('gltf-validator');
  const byPath = new Map(workerData.externalEntries);
  parentPort.on('message', async (file) => {
    try {
      parentPort.postMessage({ ok: true, rows: await validateOne(validator, byPath, file) });
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        error: error instanceof Error ? error.stack || error.message : String(error),
      });
    }
  });
}

const validateWithWorkers = async (glbs, externalEntries, workerCount) => {
  const queue = [...glbs];
  const rows = [];
  const workers = Array.from(
    { length: Math.min(workerCount, glbs.length) },
    () => new Worker(__filename, { workerData: { ashfoxGltfWorker: true, externalEntries } }),
  );
  const runWorker = (worker) =>
    new Promise((resolve, reject) => {
      const dispatch = () => {
        const file = queue.shift();
        if (!file) return resolve();
        worker.postMessage({ path: file.path, bytes: file.bytes });
      };
      worker.on('message', (msg) => {
        if (!msg.ok) return reject(new Error(msg.error));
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
const validateGlbArtifacts = async (artifacts, validator) => {
  const glbs = [];
  const externals = [];
  for (const file of artifacts) {
    const entries = file.path.endsWith('.zip')
      ? Object.entries(unzipSync(file.bytes))
          .filter(([name]) => !name.endsWith('/'))
          .map(([name, bytes]) => ({ path: `${file.path}!/${name}`, bytes }))
      : [file];
    for (const entry of entries) (entry.path.endsWith('.glb') ? glbs : externals).push(entry);
  }
  const workerCount = os.availableParallelism();
  const rows =
    !validator && glbs.length > 1 && workerCount > 1
      ? await validateWithWorkers(
          glbs,
          externals.map((f) => [f.path, f.bytes]),
          workerCount,
        )
      : await (async () => {
          const active = validator || require('gltf-validator');
          const byPath = new Map(externals.map((f) => [f.path, f.bytes]));
          const out = [];
          for (const file of glbs) out.push(...(await validateOne(active, byPath, file)));
          return out;
        })();
  return rows.sort((a, b) => compareText(a.path, b.path) || compareText(a.code, b.code));
};

module.exports = Object.freeze({ validateGlbArtifacts });
