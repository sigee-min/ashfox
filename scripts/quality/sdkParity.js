'use strict';

/**
 * Cross-engine SDK parity gate.
 *
 * 1. Re-emits every `// @ashfox:generated-start <module>` block found under
 *    `library/sdk/{three,godot,unity}/` from `library/sdk/shader-core/` and fails
 *    on any byte drift (`--write` regenerates the blocks in place).
 * 2. Verifies that every tuning key and uniform symbol declared in
 *    `library/sdk/spec/` reaches each engine SDK, or is explicitly staged in
 *    `library/sdk/spec/adoption.json` until its Phase adopts it.
 *
 * Zero external dependencies: the TypeScript spec and emitter are loaded with
 * Node's built-in type stripping.
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const ENGINES = Object.freeze({
  three: { dialect: 'glsl', generators: 'packages/engine-core/src/sdk/three' },
  godot: { dialect: 'gdshader', generators: 'packages/engine-core/src/sdk/godot' },
  unity: { dialect: 'hlsl', generators: 'packages/engine-core/src/sdk/unity' },
});

const ENGINE_FILE_EXTENSIONS = new Set([
  '.ts',
  '.glsl',
  '.gd',
  '.gdshader',
  '.gdshaderinc',
  '.cs',
  '.shader',
  '.hlsl',
  '.cginc',
]);

const MARKER_PROBE = '@ashfox:generated-';
const ADOPTION_PATH = 'library/sdk/spec/adoption.json';

const loadTs = (file) => require(path.join(REPO_ROOT, file));

const loadSpecContract = () => {
  const { WORLD_ATMO_TUNING } = loadTs('library/sdk/spec/atmo.ts');
  const { WORLD_WATER_TUNING } = loadTs('library/sdk/spec/water.ts');
  const { WETNESS_UNIFORMS } = loadTs('library/sdk/spec/wetness.ts');
  return {
    atmo: { kind: 'key', symbols: Object.keys(WORLD_ATMO_TUNING) },
    water: { kind: 'key', symbols: Object.keys(WORLD_WATER_TUNING) },
    wetness: { kind: 'uniform', symbols: Object.values(WETNESS_UNIFORMS) },
  };
};

const walkFiles = (dir) => {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (ENGINE_FILE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
};

const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');

const createKernelEmitter = (root, emitter, dialect) => {
  const cache = new Map();
  return (module) => {
    if (!cache.has(module)) {
      const file = path.join(root, 'library/sdk/shader-core', `${module}.core.glsl`);
      cache.set(module, emitter.emitShaderCore(module, fs.readFileSync(file, 'utf8'), dialect));
    }
    return cache.get(module);
  };
};

const checkGeneratedBlocks = ({ root, write, emitter }) => {
  const errors = [];
  const written = [];
  let blockFiles = 0;
  for (const [engine, { dialect }] of Object.entries(ENGINES)) {
    const emit = createKernelEmitter(root, emitter, dialect);
    for (const file of walkFiles(path.join(root, 'library/sdk', engine))) {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes(MARKER_PROBE)) continue;
      blockFiles += 1;
      const rel = relative(root, file);
      let next;
      try {
        next = emitter.spliceGeneratedBlocks(text, emit);
      } catch (error) {
        errors.push(`${rel}: ${error.message}`);
        continue;
      }
      if (next === text) continue;
      if (write) {
        fs.writeFileSync(file, next);
        written.push(rel);
      } else {
        errors.push(
          `${rel}: generated shader-core block drifted; run npm run check:sdk-parity -- --write`,
        );
      }
    }
  }
  return { errors, written, blockFiles };
};

const engineCorpus = (root, engine) =>
  [
    ...walkFiles(path.join(root, ENGINES[engine].generators)),
    ...walkFiles(path.join(root, 'library/sdk', engine)),
  ]
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const symbolPresent = (corpus, kind, symbol) =>
  kind === 'uniform'
    ? corpus.includes(symbol)
    : new RegExp(`(?:^|[^A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`).test(corpus);

const readAdoption = (root) => {
  const file = path.join(root, ADOPTION_PATH);
  if (!fs.existsSync(file)) return { pending: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};

const pendingSet = (adoption, engine, group) => new Set(adoption.pending?.[engine]?.[group] ?? []);

const checkStaleAdoption = (adoption, contract) => {
  const errors = [];
  for (const [engine, groups] of Object.entries(adoption.pending ?? {})) {
    if (!ENGINES[engine]) errors.push(`${ADOPTION_PATH}: unknown engine '${engine}'`);
    for (const [group, symbols] of Object.entries(groups ?? {})) {
      const declared = new Set(contract[group]?.symbols ?? []);
      if (!contract[group]) errors.push(`${ADOPTION_PATH}: unknown spec group '${group}'`);
      for (const symbol of symbols) {
        if (!declared.has(symbol))
          errors.push(`${ADOPTION_PATH}: ${engine}.${group} lists undeclared '${symbol}'`);
      }
    }
  }
  return errors;
};

const checkSpecContract = ({ root, contract, adoption }) => {
  const errors = checkStaleAdoption(adoption, contract);
  let pending = 0;
  for (const engine of Object.keys(ENGINES)) {
    const corpus = engineCorpus(root, engine);
    for (const [group, { kind, symbols }] of Object.entries(contract)) {
      const staged = pendingSet(adoption, engine, group);
      for (const symbol of symbols) {
        const present = symbolPresent(corpus, kind, symbol);
        if (present && staged.has(symbol)) {
          errors.push(
            `${ADOPTION_PATH}: ${engine}.${group} '${symbol}' is adopted; remove it from pending`,
          );
        } else if (!present && !staged.has(symbol)) {
          errors.push(
            `${engine}: spec ${group} ${kind} '${symbol}' is missing from the SDK and not staged`,
          );
        } else if (!present) {
          pending += 1;
        }
      }
    }
  }
  return { errors, pending };
};

const runSdkParity = (options = {}) => {
  const root = options.root ?? REPO_ROOT;
  const emitter = options.emitter ?? loadTs('library/sdk/shader-core/emit.ts');
  const contract = options.contract ?? loadSpecContract();
  const blocks = checkGeneratedBlocks({ root, write: options.write === true, emitter });
  const spec = checkSpecContract({ root, contract, adoption: readAdoption(root) });
  return {
    errors: [...blocks.errors, ...spec.errors],
    written: blocks.written,
    blockFiles: blocks.blockFiles,
    pending: spec.pending,
  };
};

const main = () => {
  const started = process.hrtime.bigint();
  const result = runSdkParity({ write: process.argv.includes('--write') });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  for (const file of result.written) process.stdout.write(`sdk-parity: regenerated ${file}\n`);
  if (result.errors.length > 0) {
    for (const error of result.errors) process.stderr.write(`sdk-parity: ${error}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `sdk-parity: ok (${result.blockFiles} generated-block files, ${result.pending} staged symbols, ${ms.toFixed(0)}ms)\n`,
  );
};

if (require.main === module) main();

module.exports = Object.freeze({ runSdkParity });
