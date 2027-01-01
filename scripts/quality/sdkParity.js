'use strict';

/**
 * SDK conformance and generated-block parity gate.
 *
 * Bevy keeps its generated blocks in the tree. Three.js templates are expanded
 * when they are read, so the emitted SDK is compared with the kernels instead.
 * The shared checks cover portable wire data, required readers and public
 * interfaces. Rendering choices and outputs are independent.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  ENGINES,
  REPO_ROOT,
  boundTuningKeys,
  checkRustBindings,
  lightVectors,
  createSourceReader,
  emittedSdkOutputs,
  engineSources,
  loadSpecContract,
  requireViaTsRegister,
} = require('./sdkParityBindings');
const { REQUIRED_INTERFACE_METHODS, checkInterfaceMethods } = require('./sdkParityInterface');
const { createWorkspaceContext } = require('./workspaceContext');
const { SHADER_KERNELS } = require('../shared/sdkLibrary');
const emitter = require('../../packages/library/sdk/shader-core/emit.ts');

const MARKER_PROBE = '@ashfox:generated-';
const AMBIENT_SPEC_PATH = 'packages/library/sdk/spec/ambient.ts';
const ENV_START = '// @ashfox:generated-start environment';
const ENV_END = '// @ashfox:generated-end environment';

const createKernelEmitter = (ctx, dialect) => {
  const cache = new Map();
  return (module) => {
    if (!cache.has(module)) {
      const file = path.join(
        ctx.repoRoot,
        'packages/library/sdk/shader-core',
        `${module}.core.glsl`,
      );
      cache.set(module, emitter.emitShaderCore(module, ctx.readSource(file), dialect));
    }
    return cache.get(module);
  };
};

const checkGeneratedBlocks = ({ ctx, write }) => {
  const errors = [];
  const written = [];
  let blockFiles = 0;
  const emit = createKernelEmitter(ctx, 'wgsl');
  const files = ctx.listFiles('packages/library/sdk/bevy', {
    extensions: ['.wgsl', '.rs'],
    ignoredDirs: [],
  });
  for (const { abs, rel } of files) {
    const text = ctx.readSource(abs);
    if (!text.includes(MARKER_PROBE)) continue;
    blockFiles += 1;
    let next;
    try {
      next = emitter.spliceGeneratedBlocks(text, emit);
    } catch (error) {
      errors.push(`${rel}: ${error.message}`);
      continue;
    }
    if (next === text) continue;
    if (write) {
      fs.writeFileSync(abs, next);
      written.push(rel);
    } else {
      errors.push(
        `${rel}: generated shader-core block drifted; run npm run check:sdk-parity -- --write`,
      );
    }
  }
  return { errors, written, blockFiles };
};

/** Each block that reached the emitted Three.js SDK must hold exactly its canonical kernel. */
const checkEmittedShaders = (ctx, files) => {
  const errors = [];
  const emit = createKernelEmitter(ctx, 'glsl');
  const sdk = files.find((file) => file.fileName === 'ashfox-three.ts')?.content ?? '';
  for (const [name, modules] of Object.entries(SHADER_KERNELS)) {
    const symbol = `__ashfoxShader_${name.replace(/[^A-Za-z0-9]+/gu, '_')}`;
    const payload = new RegExp(`^const ${symbol} = (".*");$`, 'mu').exec(sdk);
    const text = payload ? JSON.parse(payload[1]) : '';
    let cursor = 0;
    for (const module of modules.split(' ')) {
      const marker = `// @ashfox:generated-start ${module}\n`;
      const start = text.indexOf(marker, cursor);
      const end = text.indexOf(`\n// @ashfox:generated-end ${module}\n`, start);
      const body = text.slice(start + marker.length, end);
      let fault;
      if (start < 0 || end < 0) fault = 'is missing';
      else if (!body.trim()) fault = 'is empty';
      else if (body !== emit(module)) fault = 'differs from its kernel';
      if (fault) errors.push(`three: emitted ${name} block '${module}' ${fault}`);
      else cursor = end;
    }
  }
  return errors;
};

const checkSpecContract = ({ ctx, contract, read, output }) => {
  const errors = [...output.errors];
  const unsupported = [];
  const native = [];
  const sources = engineSources(ctx, 'three', read);
  for (const [group, entry] of Object.entries(contract)) {
    const keys = boundTuningKeys(sources, entry);
    for (const field of Object.keys(entry.values)) {
      const name = `${group} key '${field}'`;
      for (const engine of Object.keys(ENGINES)) {
        const capability = entry.engines?.[engine];
        if (capability === 'unsupported') {
          unsupported.push(`${engine}: spec ${name} explicitly unsupported`);
        } else if (capability !== 'required') {
          errors.push(`${engine}: spec ${name} missing capability declaration`);
        } else if (engine === 'bevy') {
          native.push({ name, group, field, value: entry.values[field] });
        } else if (!keys.has(field)) {
          errors.push(`${engine}: spec ${name} is not bound by the SDK`);
        }
      }
    }
  }
  errors.push(...checkRustBindings(output.files.bevy, contract, native));
  return { errors, unsupported };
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
  if (start < 0 || end < start) {
    return done([`${AMBIENT_SPEC_PATH}: required generated 'environment' block is missing`]);
  }
  const { projectSdkEnvironment } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/compiler/world/ambientDesign.ts'),
  );
  const readStd = (p) => {
    const full = p.startsWith('library/std/') ? path.join(root, 'packages', p) : '';
    return full && fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
  };
  const body = `${ENV_START}\n// prettier-ignore\nexport const environment = ${JSON.stringify(projectSdkEnvironment(readStd, [{ name: 'std' }]))} as const;\n${ENV_END}`;
  const next = `${text.slice(0, start)}${body}${text.slice(end + ENV_END.length)}`;
  if (next === text) return done([], [], 1);
  if (!write) {
    return done(
      [
        `${AMBIENT_SPEC_PATH}: generated environment block drifted; run npm run check:sdk-parity -- --write`,
      ],
      [],
      1,
    );
  }
  fs.writeFileSync(specFile, next);
  delete require.cache[specFile];
  return done([], [AMBIENT_SPEC_PATH], 1);
};

/** Runs all conformance checks; `sourceReads` counts distinct engine host files scanned. */
const runSdkParity = (options = {}) => {
  const root = options.root ?? REPO_ROOT;
  const ctx = options.ctx ?? createWorkspaceContext(root);
  const envBlock = checkGeneratedEnvironment({ root, write: options.write === true });
  const contract = options.contract ?? loadSpecContract();
  const blocks = checkGeneratedBlocks({ ctx, write: options.write === true });
  const requiredInterface =
    options.requiredInterface ?? (root === REPO_ROOT ? REQUIRED_INTERFACE_METHODS : {});
  const output = emittedSdkOutputs(root);
  if (root === REPO_ROOT) {
    output.errors.push(...checkEmittedShaders(ctx, output.files.three));
    const vectors = require('../../packages/library/sdk/spec/regionalVectors.json');
    if (JSON.stringify(vectors.light) !== JSON.stringify(lightVectors(contract))) {
      output.errors.push('bevy: spec lightBake and lightTint regional vectors drifted');
    }
    const binding = output.files.bevy.find(
      (f) => f.fileName === 'bevy/streaming/src/regional/light_spec.rs',
    );
    if (binding) {
      const file = path.join(root, 'packages/library/sdk', binding.fileName);
      if (!fs.existsSync(file) || binding.content !== fs.readFileSync(file, 'utf8')) {
        if (options.write) {
          fs.writeFileSync(file, binding.content);
          blocks.written.push(binding.fileName);
        } else {
          output.errors.push(
            'bevy: spec lightBake and lightTint bindings drifted; run npm run check:sdk-parity -- --write',
          );
        }
      }
    }
  }
  const read = createSourceReader(ctx);
  const spec = checkSpecContract({ ctx, contract, read, output });
  const iface = checkInterfaceMethods({ emittedFiles: output.files, requiredInterface });
  return {
    errors: [...envBlock.errors, ...blocks.errors, ...spec.errors, ...iface.errors],
    written: [...envBlock.written, ...blocks.written],
    blockFiles: envBlock.blockFiles + blocks.blockFiles,
    sourceReads: read.reads(),
    unsupported: spec.unsupported,
  };
};

const main = () => {
  const started = process.hrtime.bigint();
  const result = runSdkParity({ write: process.argv.includes('--write') });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  for (const note of result.unsupported) process.stdout.write(`sdk-parity: ${note}\n`);
  for (const file of result.written) process.stdout.write(`sdk-parity: regenerated ${file}\n`);
  if (result.errors.length > 0) {
    for (const error of result.errors) process.stderr.write(`sdk-parity: ${error}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `sdk-parity: ok (${result.blockFiles} generated-block files, ${Object.keys(SHADER_KERNELS).length} emitted shaders, ${ms.toFixed(0)}ms)\n`,
  );
};

if (require.main === module) main();

module.exports = Object.freeze({ runSdkParity, checkEmittedShaders, REQUIRED_INTERFACE_METHODS });
