'use strict';

/**
 * Light field capabilities, the Rust decoder probes and the emitted SDK files
 * of the SDK parity gate.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { loadSdkLibraryBundle } = require('../shared/sdkLibrary');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const THREE_PRODUCER_REGISTRY_REL = 'packages/library/sdk/three/core/temporalCamera/producers.ts';
const ENGINES = Object.freeze(['three', 'bevy']);
const HOST_FILE_EXTENSIONS = Object.freeze(['.ts', '.rs']);
const HOST_EXT_SET = new Set(HOST_FILE_EXTENSIONS);
const GENERATOR_ENTRYPOINT = 'packages/engine-core/src/sdk/public.ts';
// Bevy probes its required fields below, sdkparity.test.ts runs the emitted Three.js decoder.
// That decoder restores the tint only: block light must not change it.
// The fields are declared here because the spec table ships inside the Three.js SDK.
const LIGHT_CAPABILITIES = Object.freeze({
  three: {
    tintLevels: 'required',
    tintStep: 'required',
    blockLightLevels: 'unsupported',
    blockLightSubdivisions: 'unsupported',
    tintBits: 'required',
  },
  bevy: {
    tintLevels: 'required',
    tintStep: 'required',
    blockLightLevels: 'required',
    blockLightSubdivisions: 'required',
    tintBits: 'required',
  },
});

const requireViaTsRegister = (absPath) => {
  require('../tests/tsRegister').register();
  return require(absPath);
};

const loadSpecContract = () => {
  const { WORLD_LIGHT_BINDINGS } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/library/sdk/spec/lightBake.ts'),
  );
  return Object.fromEntries(
    Object.entries(WORLD_LIGHT_BINDINGS).map(([group, { values }]) => [
      group,
      { values, engines: LIGHT_CAPABILITIES },
    ]),
  );
};

// Boundary samples for both the emitted reader and the Cargo regional fixture.
const lightVectors = ({ lightBake, lightTint }) => {
  const { tintLevels, tintStep, blockLightLevels, blockLightSubdivisions } = lightBake.values;
  const { tintBits } = lightTint.values;
  const top = tintLevels - 1;
  const max = blockLightLevels * blockLightSubdivisions;
  const sample = (r, g, b, block) => [
    [r | (g << tintBits) | (b << (2 * tintBits)), block, 0, 0],
    [1 + r * tintStep, 1 + g * tintStep, 1 + b * tintStep, block / blockLightSubdivisions],
  ];
  return [
    sample(0, 0, 0, 0),
    sample(top, 1, 0, 1),
    sample(0, top, 1, max),
    [[1 << (3 * tintBits), 0, 0, 0], null],
    [[0, max + 1, 0, 0], null],
    ...(tintLevels < 1 << tintBits ? [[[tintLevels, 0, 0, 0], null]] : []),
  ];
};

const rustProbe = ([bytes, levels]) => {
  const read = `read_light_st(&[${bytes}])`;
  const bind = `bind_light_st(&[${bytes}], [7,9])`;
  if (!levels) return `${read}.is_none() && ${bind}.is_none()`;
  const checks = levels.map((v, i) => `sample[${i}] == ${v}_f32`);
  return `match ${read} {
    Some(sample) => ${checks.join(' && ')} &&
      u32::from_le_bytes(${bind}.unwrap()) == u32::from_le_bytes([7,9,${bytes.slice(0, 2)}]),
    None => false,
  }`;
};

// Let rustc resolve names, lint unused private bindings and evaluate the actual
// decoder. No executable is linked or run by the static gate.
const checkRustBindings = (files, contract, fields) => {
  if (!fields.length) return [];
  const directory = 'bevy/streaming/src/regional/';
  const fail = (reason) => [`bevy: spec ${fields.map((f) => f.name).join(', ')}: ${reason}`];
  const source = (name) => files.filter((f) => f.fileName === directory + name);
  const spec = source('light_spec.rs');
  const reader = source('light.rs');
  if (spec.length !== 1 || reader.length !== 1) {
    return fail('expected exactly one required Rust binding and reader');
  }
  const { safeRustField } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/sdk/hookSchemaBase.ts'),
  );
  const probes = lightVectors(contract)
    .map(rustProbe)
    .map((expr) => `(${expr})`)
    .join(' && ');
  // Shadow one imported constant at a time. A field that is merely read and
  // discarded cannot change a decoded value, rejection or packed result.
  const mutations = fields.map(({ group, field, value, name }, i) => {
    const id = safeRustField(`${group}_${field}`).toUpperCase();
    const type = Number.isInteger(value) ? 'u8' : 'f32';
    return `const _: () = assert!(light_spec::${id} == ${value}_${type}, "drifted ${name}");
      mod probe_${i} {
        ${reader[0].content}
        const ${id}: ${type} = 0_${type};
        const _: () = assert!(!(${probes}), "ignored ${name}");
      }`;
  });
  const input = `mod light_spec { ${spec[0].content} }
    mod light { ${reader[0].content}
      const _: () = assert!(${probes}, "incorrect light sample");
    }
    ${mutations.join('\n')}`;
  const result = spawnSync(
    'rustc',
    [
      '--edition=2024',
      '--error-format=short',
      '--cfg',
      'feature="render"',
      '--crate-type=lib',
      '--emit=metadata',
      '-Ddead_code',
      '-o',
      '-',
      '-',
    ],
    { input, encoding: 'utf8', timeout: 60000 },
  );
  if (result.status !== 0) {
    return fail(result.error?.message ?? result.stderr.trim());
  }
  return [];
};

const blankPreservingNewlines = (text) => text.replace(/[^\n]/g, ' ');

/** Blanks comments and string bodies of Rust text, so only executable code is matched. */
const stripComments = (text) =>
  text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"((?:\\.|[^"\\\n])*)"/g, (match, dq) =>
    dq !== undefined
      ? match[0] + blankPreservingNewlines(match.slice(1))
      : blankPreservingNewlines(match),
  );

const generateThreeProducerRegistry = (root) => {
  const { discoverLookPhase2Inventory, renderThreeProducerRegistry } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/sdk/temporalCamera/discovery.ts'),
  );
  const library = loadSdkLibraryBundle(root);
  const inventory = discoverLookPhase2Inventory('three', 'v185', library);
  return renderThreeProducerRegistry(inventory, { mode: 'module' });
};

const syncProducerRegistry = (root, write = false) => {
  const abs = path.join(root, THREE_PRODUCER_REGISTRY_REL);
  let next;
  try {
    next = generateThreeProducerRegistry(root);
  } catch (error) {
    return {
      written: false,
      errors: [`${THREE_PRODUCER_REGISTRY_REL}: ${error.message}`],
    };
  }
  const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n') : null;
  if (current === next) return { written: false, errors: [] };
  if (write) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, next);
    return { written: true, errors: [] };
  }
  return {
    written: false,
    errors: [
      `${THREE_PRODUCER_REGISTRY_REL}: generated Phase 2 producer registry drifted; run node scripts/quality/sdkParityBindings.js --write`,
    ],
  };
};

const emittedSdkOutputs = (root) => {
  const entry = path.join(root, GENERATOR_ENTRYPOINT);
  const files = Object.fromEntries(ENGINES.map((engine) => [engine, []]));
  if (!fs.existsSync(entry)) {
    return {
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`],
    };
  }
  const errors = [];
  if (root === REPO_ROOT) {
    errors.push(...syncProducerRegistry(root, false).errors);
  }
  let generateRuntimeSdk;
  try {
    ({ generateRuntimeSdk } = requireViaTsRegister(entry));
    if (typeof generateRuntimeSdk !== 'function') {
      throw new Error('SDK generator source is missing generateRuntimeSdk');
    }
  } catch (error) {
    return { files, errors: [`${GENERATOR_ENTRYPOINT}: ${error.message}`] };
  }
  for (const engine of ENGINES) {
    try {
      files[engine] = generateRuntimeSdk(engine)
        .filter((file) => HOST_EXT_SET.has(path.extname(file.fileName)))
        .map((file) => ({
          fileName: file.fileName,
          content: file.content,
          ...(engine === 'bevy' && { code: stripComments(file.content) }),
        }));
    } catch (error) {
      errors.push(`${engine}: SDK generator failed: ${error.message}`);
    }
  }
  return { files, errors };
};

if (require.main === module) {
  const write = process.argv.includes('--write');
  const result = syncProducerRegistry(REPO_ROOT, write);
  if (result.written) {
    process.stdout.write(`sdk-parity: regenerated ${THREE_PRODUCER_REGISTRY_REL}\n`);
  }
  if (result.errors.length > 0) {
    for (const err of result.errors) process.stderr.write(`sdk-parity: ${err}\n`);
    process.exitCode = 1;
  } else if (!result.written) {
    process.stdout.write(`sdk-parity: ${THREE_PRODUCER_REGISTRY_REL} ok\n`);
  }
}

module.exports = Object.freeze({
  ENGINES,
  REPO_ROOT,
  checkRustBindings,
  lightVectors,
  emittedSdkOutputs,
  loadSpecContract,
  requireViaTsRegister,
});
