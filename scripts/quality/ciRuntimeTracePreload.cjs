'use strict';

const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const childProcess = require('node:child_process');
const workerThreads = require('node:worker_threads');

const OWN_NAMES_KEY = Symbol.for('ashfox.ciRuntimeTrace.ownNames');
const originalOwnNames = Object.getOwnPropertyNames;
// Mixed barrels emit __export between __hasOwnProp and __copyProps.
const cjsCopyHelper =
  /^(var __defProp\d* = Object\.defineProperty;\nvar __getOwnPropDesc\d* = Object\.getOwnPropertyDescriptor;\nvar __getOwnPropNames\d* = )Object\.getOwnPropertyNames(?=;\nvar __hasOwnProp\d* = Object\.prototype\.hasOwnProperty;\nvar __(?:copyProps|export)\d* = )/m;

const watchDescendantLaunches = (onLaunch) => {
  const watchCall = (owner, name) => {
    const original = owner[name];
    owner[name] = function tracedLaunch(...args) {
      onLaunch();
      return Reflect.apply(original, this, args);
    };
  };
  watchCall(childProcess.ChildProcess.prototype, 'spawn');
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) watchCall(childProcess, name);
  workerThreads.Worker = new Proxy(workerThreads.Worker, {
    construct(target, args, newTarget) {
      onLaunch();
      return Reflect.construct(target, args, newTarget);
    },
  });
  Module.syncBuiltinESMExports();
};

const TRACE_DIR = process.env.ASHFOX_RUNTIME_TRACE_DIR;
if (TRACE_DIR) {
  const ROOT = path.resolve(__dirname, '..', '..');
  const norm = (file) => path.relative(ROOT, file).replace(/\\/g, '/');
  const isRepoFile = (file) => {
    if (!file || file === __filename || !path.isAbsolute(file)) return false;
    const rel = norm(file);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.startsWith('node_modules/');
  };
  const isEngineSrc = (rel) =>
    rel.startsWith('packages/engine-core/src/') &&
    /\.[cm]?[jt]sx?$/.test(rel) &&
    !rel.endsWith('.d.ts');
  const isEngineTest = (rel) =>
    rel.startsWith('packages/engine-core/tests/') && rel.endsWith('.test.ts');

  const trackedExports = new WeakMap();
  let currentUnit = null;
  let loaded = new Set();
  let visited = new WeakSet();
  let reads = new Set();
  let namespaceReads = new Set();
  let descendantActivity = false;
  let seq = 0;
  let innerGetterFired = false;
  let compilerReady = false;
  const originalKeys = Object.keys;

  watchDescendantLaunches(() => {
    if (currentUnit) descendantActivity = true;
  });

  const flushUnit = () => {
    if (!currentUnit) return;
    const record = {
      unit: currentUnit,
      loaded: [...loaded].sort(),
      reads: [...reads].sort().map((pair) => pair.split('\0')),
      namespaceReads: [...namespaceReads].sort(),
      descendantActivity,
    };
    const outFile = path.join(TRACE_DIR, `${process.pid}-${seq++}.ndjson`);
    fs.appendFileSync(outFile, `${JSON.stringify(record)}\n`);
    currentUnit = null;
    loaded = new Set();
    visited = new WeakSet();
    reads = new Set();
    namespaceReads = new Set();
    descendantActivity = false;
  };

  // Cached imports share subtrees. Walk each module once per unit. Later
  // requires pass through patchedLoad, and cache replacements have new identities.
  const recordLoadedTree = (mod) => {
    if (!mod || !mod.filename || visited.has(mod)) return;
    visited.add(mod);
    if (isRepoFile(mod.filename)) loaded.add(norm(mod.filename));
    for (const child of mod.children ?? []) recordLoadedTree(child);
  };

  const wrapExports = (exportsObj, rel) => {
    if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) return;
    trackedExports.set(exportsObj, rel);
    for (const key of originalKeys(exportsObj)) {
      const desc = Object.getOwnPropertyDescriptor(exportsObj, key);
      if (!desc || !desc.configurable || typeof desc.get !== 'function') continue;
      const origGet = desc.get;
      // Raster loops can read the same export millions of times. Record a leaf
      // once per unit, but always invoke live getters and follow barrel reads.
      let recorded = -1;
      Object.defineProperty(exportsObj, key, {
        configurable: true,
        enumerable: desc.enumerable,
        set: desc.set,
        get() {
          innerGetterFired = false;
          try {
            const value = origGet.call(this);
            if (!innerGetterFired && currentUnit && recorded !== seq) {
              reads.add(`${rel}\0${key}`);
              recorded = seq;
            }
            return value;
          } finally {
            innerGetterFired = true;
          }
        },
      });
    }
  };

  globalThis[OWN_NAMES_KEY] = originalOwnNames;

  const origCompile = Module.prototype._compile;
  Module.prototype._compile = function patchedCompile(content, filename) {
    if (/\.tsx?$/.test(filename) && isRepoFile(filename)) {
      // esbuild enumerates exports to wire CommonJS getters. Reading the
      // resulting getters or enumerating the namespace in source still counts.
      content = content.replace(
        cjsCopyHelper,
        (_, binding) => `${binding}globalThis[Symbol.for('ashfox.ciRuntimeTrace.ownNames')]`,
      );
    }
    const result = origCompile.call(this, content, filename);
    if (isRepoFile(filename)) {
      const rel = norm(filename);
      if (currentUnit) loaded.add(rel);
      if (isEngineSrc(rel)) wrapExports(this.exports, rel);
    }
    return result;
  };

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    let resolved = null;
    try {
      resolved = Module._resolveFilename(request, parent, isMain);
    } catch {
      return origLoad.call(this, request, parent, isMain);
    }
    const rel = isRepoFile(resolved) ? norm(resolved) : null;
    const isTestEntry =
      rel &&
      isEngineTest(rel) &&
      parent?.filename &&
      norm(parent.filename) === 'packages/engine-core/run.js';
    if (isTestEntry) {
      flushUnit();
      if (!compilerReady) {
        // The runner's TypeScript hook starts a compiler worker on first use.
        // Warm it outside unit attribution so only test launches trigger fallback.
        require('esbuild').transformSync('');
        compilerReady = true;
      }
      currentUnit = rel;
      loaded.add(rel);
    } else if (currentUnit && rel) {
      loaded.add(rel);
      const cached = Module._cache[resolved];
      if (cached) recordLoadedTree(cached);
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const recordNamespaceRead = (target) => {
    if (!currentUnit) return;
    const rel = trackedExports.get(target);
    if (rel) namespaceReads.add(rel);
  };

  for (const method of ['keys', 'entries', 'values', 'getOwnPropertyNames']) {
    const orig = Object[method];
    Object[method] = function patchedObjectMethod(target) {
      recordNamespaceRead(target);
      return orig.call(this, target);
    };
  }

  const originalOwnKeys = Reflect.ownKeys;
  Reflect.ownKeys = function patchedOwnKeys(target) {
    recordNamespaceRead(target);
    return originalOwnKeys(target);
  };

  if (typeof process.send === 'function') {
    const origSend = process.send.bind(process);
    process.send = function patchedSend(msg, ...rest) {
      if (msg && msg.type === 'done') flushUnit();
      return origSend(msg, ...rest);
    };
  }
  process.on('beforeExit', flushUnit);
}

module.exports = { PRELOAD_PATH: __filename };
