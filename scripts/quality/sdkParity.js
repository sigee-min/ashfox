'use strict';

/**
 * Cross-engine SDK parity gate.
 *
 * 1. Re-emits every `// @ashfox:generated-start <module>` block found under
 *    `library/sdk/{three,godot,unity}/` from `library/sdk/shader-core/` and fails
 *    on any byte drift (`--write` regenerates the blocks in place).
 * 2. Verifies that every tuning key and uniform symbol declared in
 *    `library/sdk/spec/` is bound by each engine SDK, or is explicitly staged
 *    in `library/sdk/spec/adoption.json` until its Phase adopts it. A tuning
 *    key is bound only by a member access on the spec constant (or an alias
 *    assigned from it) in the engine generator, or by a library template the
 *    generator projects the constant onto. A uniform is bound only by a shader
 *    `uniform` or HLSL scalar/vector declaration in a standalone shader source
 *    file, the same declaration in a shader file actually emitted by the
 *    engine's normal generator entrypoint (`generateRuntimeSdk`), a host
 *    setter call whose name argument is exactly the uniform, or a Three.js
 *    `uniforms` entry. Comments, host string literals and generator templates
 *    that merely look like declarations never count: generator code is never
 *    read lexically for declarations, so an unused template cannot adopt a
 *    uniform. When the entrypoint is absent nothing is inferred (fail closed);
 *    when it throws the gate fails.
 *
 * The TypeScript spec and emitter are loaded with Node's built-in type
 * stripping; the generator entrypoint, whose imports are extensionless, is
 * loaded through the repository's `scripts/tests/tsRegister` hook.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  IDENT,
  addAliasKeyAccesses,
  addDerivedSpecKeys,
  createSourceReader,
  escapeRegExp,
  sourceAliases,
  stripComments,
} = require('./sdkParitySources');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const ENGINES = Object.freeze({
  three: { dialect: 'glsl', generators: 'packages/engine-core/src/sdk/three' },
  godot: {
    dialect: 'gdshader',
    generators: 'packages/engine-core/src/sdk/godot',
  },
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

/** Standalone shader sources: the only files whose declarations are read as shader text. */
const SHADER_FILE_EXTENSIONS = new Set([
  '.glsl',
  '.gdshader',
  '.gdshaderinc',
  '.shader',
  '.hlsl',
  '.cginc',
]);

const GENERATOR_ENTRYPOINT = 'packages/engine-core/src/sdk/index.ts';
const MARKER_PROBE = '@ashfox:generated-';
const ADOPTION_PATH = 'library/sdk/spec/adoption.json';

/**
 * Shader targets whose generated blocks are mandatory (#356 sky & terrain-array,
 * #361 water optics adoption): removing a marker pair fails the gate instead of
 * silently dropping the file from byte-parity enforcement.
 */
const REQUIRED_SHADER_BLOCKS = Object.freeze({
  'library/sdk/three/adapters/v185/shaders/worldSky.frag.glsl': ['noise', 'sky'],
  'library/sdk/godot/v4/shaders/ashfox_world_sky.gdshader': ['noise', 'sky'],
  'library/sdk/unity/v6/shaders/AshfoxWorldSky.shader': ['noise', 'sky'],
  'library/sdk/three/adapters/v185/shaders/worldPom.glsl': ['terrainPom'],
  'library/sdk/three/adapters/v185/shaders/worldAerial.glsl': ['aerial'],
  'library/sdk/godot/v4/shaders/ashfox_terrain_arr.gdshader': ['terrainPom', 'aerial'],
  'library/sdk/unity/v6/shaders/AshfoxWorldTerrainArray.shader': ['terrainPom', 'aerial'],
  'library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl': ['noise', 'waterOptics'],
  'library/sdk/godot/v4/shaders/ashfox_world_water.gdshader': ['noise', 'waterOptics'],
  'library/sdk/unity/v6/shaders/AshfoxWorldWater.shader': ['noise', 'waterOptics'],
});

const loadTs = (file) => require(path.join(REPO_ROOT, file));

const keySpec = (source, specType, specFile, obj) => ({
  kind: 'key',
  source,
  specType,
  specFile,
  symbols: Object.keys(obj),
});

const loadSpecContract = () => {
  const { WORLD_ATMO_TUNING } = loadTs('library/sdk/spec/atmo.ts');
  const { WORLD_WATER_TUNING } = loadTs('library/sdk/spec/water.ts');
  const { WETNESS_TUNING, WETNESS_UNIFORMS } = loadTs('library/sdk/spec/wetness.ts');
  const { LOOK_QUALITY_TIERS } = loadTs('library/sdk/spec/look.ts');
  return {
    atmo: keySpec(
      'WORLD_ATMO_TUNING',
      'AtmoTuningSpec',
      'library/sdk/spec/atmo.ts',
      WORLD_ATMO_TUNING,
    ),
    water: keySpec(
      'WORLD_WATER_TUNING',
      'WaterTuningSpec',
      'library/sdk/spec/water.ts',
      WORLD_WATER_TUNING,
    ),
    wetness: keySpec(
      'WETNESS_TUNING',
      'WetnessTuningSpec',
      'library/sdk/spec/wetness.ts',
      WETNESS_TUNING,
    ),
    wetnessUniforms: {
      kind: 'uniform',
      source: 'WETNESS_UNIFORMS',
      symbols: Object.values(WETNESS_UNIFORMS),
    },
    look: keySpec(
      'LOOK_QUALITY_TIERS',
      'LookQualitySpec',
      'library/sdk/spec/look.ts',
      LOOK_QUALITY_TIERS.balanced,
    ),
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

const checkRequiredBlocks = (root, required) => {
  const errors = [];
  for (const [rel, modules] of Object.entries(required)) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
      errors.push(`${rel}: required shader-core target is missing`);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    for (const module of modules) {
      const start = new RegExp(`^\\s*// @ashfox:generated-start ${module}\\s*$`, 'm');
      if (!start.test(text)) errors.push(`${rel}: required generated '${module}' block is missing`);
    }
  }
  return errors;
};

const engineSources = (root, engine, read) => {
  const corpus = (dir) => {
    const files = walkFiles(path.join(root, dir));
    const views = files.map(read);
    const shaderText = views.filter((_, i) => SHADER_FILE_EXTENSIONS.has(path.extname(files[i])));
    return {
      text: views.map((view) => view.text).join('\n'),
      code: views.map((view) => view.code).join('\n'),
      codes: views.map((view) => view.code),
      shader: shaderText.map((view) => view.text).join('\n'),
    };
  };
  return {
    generators: corpus(ENGINES[engine].generators),
    library: corpus(`library/sdk/${engine}`),
  };
};

/** Top-level keys of the object literal assigned to `name` in `code`. */
const objectLiteralKeys = (code, name) => {
  const keys = new Set();
  const decl = new RegExp(`\\bconst\\s+${escapeRegExp(name)}(?:\\s*:\\s*[^=]+)?\\s*=\\s*\\{`, 'g');
  for (const match of code.matchAll(decl)) {
    let depth = 0;
    let segmentStart = match.index + match[0].length;
    for (let i = segmentStart - 1; i < code.length; i += 1) {
      const c = code[i];
      if (c === '{' || c === '[' || c === '(') depth += 1;
      else if (c === '}' || c === ']' || c === ')') depth -= 1;
      if (depth === 0) {
        const key = new RegExp(`^\\s*(${IDENT})\\s*:`).exec(code.slice(segmentStart, i));
        if (key) keys.add(key[1]);
        break;
      }
      if (depth === 1 && c === ',') {
        const key = new RegExp(`^\\s*(${IDENT})\\s*:`).exec(code.slice(segmentStart, i));
        if (key) keys.add(key[1]);
        segmentStart = i + 1;
      }
    }
  }
  return keys;
};

/**
 * Tuning keys an engine binds from `source`: member accesses on the constant or
 * on aliases assigned from it in generator code, plus keys of library template
 * objects the generator projects the constant onto via `pickKnownKeys`. Only
 * the `code` views are searched, so string literals that merely spell a
 * binding (`"WETNESS_TUNING.puddleThreshold"`) never count.
 */
const boundTuningKeys = (sources, { source, specType, specFile }, root) => {
  const generators = sources.generators.code;
  const library = sources.library.code;
  const bound = new Set();
  addAliasKeyAccesses(generators, sourceAliases(generators, source), bound);
  for (const code of sources.library.codes) {
    addAliasKeyAccesses(code, sourceAliases(code, source, specType), bound);
  }
  addDerivedSpecKeys(root, library, specFile, source, bound);
  const projection = new RegExp(
    `\\bpickKnownKeys\\s*\\(\\s*${escapeRegExp(source)}\\s*,\\s*(${IDENT})\\s*\\)`,
    'g',
  );
  for (const match of generators.matchAll(projection)) {
    for (const key of objectLiteralKeys(library, match[1])) bound.add(key);
  }
  return bound;
};

const UNIFORM_SETTERS = [
  // Godot: ShaderMaterial / RenderingServer.
  'set_shader_parameter',
  'set_shader_param',
  'material_set_param',
  'global_shader_parameter_set',
  // Unity: Material / MaterialPropertyBlock / Shader globals.
  'PropertyToID',
  'Set(?:Global)?(?:Float|Int|Integer|Vector|Color|Texture|Matrix)',
  // WebGL.
  'getUniformLocation',
].join('|');

/** Whether some match of `pattern` in `text` starts in executable code. */
const matchesFromCode = ({ text, code }, pattern) => {
  for (const match of text.matchAll(pattern)) {
    if (code[match.index] === text[match.index]) return true;
  }
  return false;
};

const DECLARATION_TYPES = '(?:float|half|int|uint|bool)[1-4]?(?:x[1-4])?';

/** Shader declaration patterns for a uniform spelled by the regexp fragment `id`. */
const declarationPatterns = (id) => [
  new RegExp(`\\buniform\\s+(?:${IDENT}\\s+)*${id}`),
  new RegExp(`\\b${DECLARATION_TYPES}\\s+${id}\\s*[;:=]`),
];

/**
 * Comment-free shader text each engine's normal generator entrypoint actually
 * emits: only output files with a shader extension count, so declarations are
 * proven by the real output sink rather than inferred from generator source.
 * A root without the entrypoint file or its `generateRuntimeSdk` export is
 * reported as an error naming the generator source and emits nothing (fail
 * closed); a generator that throws is reported as an error and also emits
 * nothing.
 */
const emittedShaderSources = (root) => {
  const entry = path.join(root, GENERATOR_ENTRYPOINT);
  const emitted = Object.fromEntries(Object.keys(ENGINES).map((engine) => [engine, '']));
  if (!fs.existsSync(entry)) {
    return {
      emitted,
      errors: [`${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`],
    };
  }
  const errors = [];
  let generateRuntimeSdk;
  try {
    require('../tests/tsRegister').register();
    ({ generateRuntimeSdk } = require(entry));
    if (typeof generateRuntimeSdk !== 'function')
      throw new Error('SDK generator source is missing generateRuntimeSdk');
  } catch (error) {
    return { emitted, errors: [`${GENERATOR_ENTRYPOINT}: ${error.message}`] };
  }
  for (const engine of Object.keys(ENGINES)) {
    try {
      emitted[engine] = generateRuntimeSdk(engine)
        .filter((file) => SHADER_FILE_EXTENSIONS.has(path.extname(file.fileName)))
        .map((file) => stripComments(file.content, path.extname(file.fileName)).text)
        .join('\n');
    } catch (error) {
      errors.push(`${engine}: SDK generator failed: ${error.message}`);
    }
  }
  return { emitted, errors };
};

/**
 * Whether `name` is bound as a uniform: a `uniform` or HLSL constant
 * declaration in a standalone shader source file or in generator-emitted
 * shader output, a host setter call whose name argument is exactly `name`, or
 * a Three.js `uniforms` entry. Host string literals, including
 * declaration-shaped ones and generator templates, bare names and object keys
 * that merely spell the name never count.
 */
const uniformBound = ({ generators, library, emitted }, name) => {
  const id = escapeRegExp(name);
  const end = '(?![A-Za-z0-9_$])';
  const declarations = declarationPatterns(`${id}${end}`);
  const hostBindings = [
    new RegExp(`\\b(?:${UNIFORM_SETTERS})\\s*\\(\\s*(?:[^,()"'\`]+,\\s*)?&?(["'\`])${id}\\1`, 'g'),
    new RegExp(`\\buniforms\\s*\\[\\s*(["'\`])${id}\\1\\s*\\]`, 'g'),
  ];
  const codeBindings = [
    new RegExp(`\\buniforms\\s*\\??\\.\\s*${id}${end}`),
    new RegExp(`(?<![A-Za-z0-9_$.])${id}\\s*:\\s*\\{\\s*value\\s*:`),
  ];
  if (declarations.some((pattern) => pattern.test(emitted))) return true;
  return [generators, library].some(
    (view) =>
      declarations.some((pattern) => pattern.test(view.shader)) ||
      hostBindings.some((pattern) => matchesFromCode(view, pattern)) ||
      codeBindings.some((pattern) => pattern.test(view.code)),
  );
};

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

const checkSpecContract = ({ root, contract, adoption, read }) => {
  const errors = checkStaleAdoption(adoption, contract);
  const output = emittedShaderSources(root);
  errors.push(...output.errors);
  let pending = 0;
  for (const engine of Object.keys(ENGINES)) {
    const sources = {
      ...engineSources(root, engine, read),
      emitted: output.emitted[engine],
    };
    for (const [group, entry] of Object.entries(contract)) {
      const { kind, symbols } = entry;
      const staged = pendingSet(adoption, engine, group);
      const keys = kind === 'key' ? boundTuningKeys(sources, entry, root) : null;
      for (const symbol of symbols) {
        const present = keys ? keys.has(symbol) : uniformBound(sources, symbol);
        if (present && staged.has(symbol)) {
          errors.push(
            `${ADOPTION_PATH}: ${engine}.${group} '${symbol}' is adopted; remove it from pending`,
          );
        } else if (!present && !staged.has(symbol)) {
          errors.push(
            `${engine}: spec ${group} ${kind} '${symbol}' is not bound by the SDK and not staged`,
          );
        } else if (!present) {
          pending += 1;
        }
      }
    }
  }
  return { errors, pending };
};

/** Runs both parity checks; `sourceReads` counts distinct engine files scanned for bindings. */
const runSdkParity = (options = {}) => {
  const root = options.root ?? REPO_ROOT;
  const emitter = options.emitter ?? loadTs('library/sdk/shader-core/emit.ts');
  const contract = options.contract ?? loadSpecContract();
  const blocks = checkGeneratedBlocks({
    root,
    write: options.write === true,
    emitter,
  });
  const required = checkRequiredBlocks(
    root,
    options.requiredBlocks ?? (root === REPO_ROOT ? REQUIRED_SHADER_BLOCKS : {}),
  );
  const read = createSourceReader();
  const spec = checkSpecContract({
    root,
    contract,
    adoption: readAdoption(root),
    read,
  });
  return {
    errors: [...blocks.errors, ...required, ...spec.errors],
    written: blocks.written,
    blockFiles: blocks.blockFiles,
    pending: spec.pending,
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
    `sdk-parity: ok (${result.blockFiles} generated-block files, ${result.pending} staged symbols, ${ms.toFixed(0)}ms)\n`,
  );
};

if (require.main === module) main();

module.exports = Object.freeze({ runSdkParity });
