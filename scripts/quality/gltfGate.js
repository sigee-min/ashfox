'use strict';

/**
 * glTF validity gate for the product oracle: every `.glb` the oracle builds,
 * including GLBs inside `.zip` pack artifacts, is run through the Khronos glTF
 * validator before any digest is compared or sealed, so a reseal can never
 * bless spec-invalid output. Errors and warnings both fail.
 */
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { unzipSync } = require('fflate');
const { compareText } = require('../shared');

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
const validateGlbArtifacts = async (artifacts, validator) => {
  const files = expandArtifacts(artifacts);
  const glbs = files.filter((item) => item.path.endsWith('.glb'));
  // One validator pool per process, sized to the CPUs of the runner.
  const workerCount = os.availableParallelism();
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

module.exports = Object.freeze({ validateGlbArtifacts });
