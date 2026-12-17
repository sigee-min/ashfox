'use strict';

/**
 * SDK conformance and generated-block parity gate.
 *
 * 1. Re-emits every still-shipped `// @ashfox:generated-start <module>` block
 *    under `packages/library/sdk/{three,godot,unity}/` from
 *    `packages/library/sdk/shader-core/` and fails on any byte drift (`--write`
 *    regenerates the blocks in place). Engines need not implement optional
 *    effects; only shipped blocks are checked.
 * 2. Re-projects the generated `environment` block in
 *    `packages/library/sdk/spec/ambient.ts` from live `std` imports.
 * 3. Verifies that every required portable manifest binding owned by
 *    `packages/library/sdk/spec/worldManifest.ts` and every retained public
 *    actor binding method is emitted by each engine SDK, with no adoption
 *    ledger or silent exemptions.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createSourceReader } = require('./sdkParitySources');
const {
  ENGINES,
  boundTuningKeys,
  emittedSdkOutputs,
  engineSources,
  walkFiles,
} = require('./sdkParityBindings');
const { REQUIRED_INTERFACE_METHODS, checkInterfaceMethods } = require('./sdkParityInterface');
const { REPO_ROOT, loadSpecContract, loadTs, requireViaTsRegister } = require('./sdkParitySpec');

const MARKER_PROBE = '@ashfox:generated-';
const AMBIENT_SPEC_PATH = 'packages/library/sdk/spec/ambient.ts';
const ENV_START = '// @ashfox:generated-start environment';
const ENV_END = '// @ashfox:generated-end environment';

const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');

const createKernelEmitter = (root, emitter, dialect) => {
  const cache = new Map();
  return (module) => {
    if (!cache.has(module)) {
      const file = path.join(root, 'packages/library/sdk/shader-core', `${module}.core.glsl`);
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
    for (const file of walkFiles(path.join(root, 'packages/library/sdk', engine))) {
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

const checkSpecContract = ({ root, contract, read, output }) => {
  const errors = [...output.errors];
  for (const engine of Object.keys(ENGINES)) {
    const sources = engineSources(root, engine, read);
    for (const [group, entry] of Object.entries(contract)) {
      const keys = boundTuningKeys(sources, entry);
      for (const symbol of entry.symbols) {
        if (!keys.has(symbol)) {
          errors.push(`${engine}: spec ${group} ${entry.kind} '${symbol}' is not bound by the SDK`);
        }
      }
    }
  }
  return { errors };
};

const checkGeneratedEnvironment = ({ root, write }) => {
  const specFile = path.join(root, AMBIENT_SPEC_PATH);
  const done = (errors = [], written = [], blockFiles = 0) => ({ errors, written, blockFiles });
  const hasStd = fs.existsSync(path.join(root, 'packages/library/std/core/index.ashfox'));
  if (!fs.existsSync(specFile)) {
    return root === REPO_ROOT
      ? done([`${AMBIENT_SPEC_PATH}: required environment target is missing`])
      : done();
  }
  if (root !== REPO_ROOT && !hasStd) return done();
  const text = fs.readFileSync(specFile, 'utf8');
  const [start, end] = [text.indexOf(ENV_START), text.indexOf(ENV_END)];
  if (start < 0 || end < start)
    return done([`${AMBIENT_SPEC_PATH}: required generated 'environment' block is missing`]);
  const { projectSdkEnvironment } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/compiler/world/ambientDesign.ts'),
  );
  const readStd = (p) => {
    const full = p.startsWith('library/std/') ? path.join(root, 'packages', p) : '';
    return full && fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
  };
  const body = `${ENV_START}\n// prettier-ignore\nexport const environment = ${JSON.stringify(projectSdkEnvironment(readStd))} as const;\n${ENV_END}`;
  const next = `${text.slice(0, start)}${body}${text.slice(end + ENV_END.length)}`;
  if (next === text) return done([], [], 1);
  if (!write) {
    const msg = `${AMBIENT_SPEC_PATH}: generated environment block drifted; run npm run check:sdk-parity -- --write`;
    return done([msg], [], 1);
  }
  fs.writeFileSync(specFile, next);
  delete require.cache[specFile];
  return done([], [AMBIENT_SPEC_PATH], 1);
};

/** Runs all conformance checks; `sourceReads` counts distinct engine host files scanned. */
const runSdkParity = (options = {}) => {
  const root = options.root ?? REPO_ROOT;
  const envBlock = checkGeneratedEnvironment({ root, write: options.write === true });
  const emitter = options.emitter ?? loadTs('packages/library/sdk/shader-core/emit.ts');
  const contract = options.contract ?? loadSpecContract();
  const blocks = checkGeneratedBlocks({
    root,
    write: options.write === true,
    emitter,
  });
  const requiredInterface =
    options.requiredInterface ?? (root === REPO_ROOT ? REQUIRED_INTERFACE_METHODS : {});
  const output = emittedSdkOutputs(root);
  const read = createSourceReader();
  const spec = checkSpecContract({ root, contract, read, output });
  const iface = checkInterfaceMethods({
    emittedFiles: output.files,
    requiredInterface,
  });
  return {
    errors: [...envBlock.errors, ...blocks.errors, ...spec.errors, ...iface.errors],
    written: [...envBlock.written, ...blocks.written],
    blockFiles: envBlock.blockFiles + blocks.blockFiles,
    sourceReads: read.reads(),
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
    `sdk-parity: ok (${result.blockFiles} generated-block files, ${ms.toFixed(0)}ms)\n`,
  );
};

if (require.main === module) main();

module.exports = Object.freeze({ runSdkParity, REQUIRED_INTERFACE_METHODS });
