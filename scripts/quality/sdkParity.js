'use strict';

/**
 * Cross-engine SDK parity gate.
 *
 * 1. Re-emits every `// @ashfox:generated-start <module>` block found under
 *    `packages/library/sdk/{three,godot,unity}/` from `packages/library/sdk/shader-core/` and fails
 *    on any byte drift (`--write` regenerates the blocks in place).
 * 2. Verifies that every tuning key and uniform symbol declared in
 *    `packages/library/sdk/spec/` is bound by each engine SDK, or is explicitly staged
 *    in `packages/library/sdk/spec/adoption.json` until its Phase adopts it. A tuning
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
 * stripping; the generator entrypoint and `worldManifest.ts` (which imports
 * a sibling module) load through the repository's `scripts/tests/tsRegister` hook.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createSourceReader } = require('./sdkParitySources');
const {
  ENGINES,
  boundTuningKeys,
  emittedSdkOutputs,
  engineSources,
  uniformBound,
  walkFiles,
} = require('./sdkParityBindings');
const { REQUIRED_INTERFACE_METHODS, checkInterfaceMethods } = require('./sdkParityInterface');
const { REPO_ROOT, loadSpecContract, loadTs, requireViaTsRegister } = require('./sdkParitySpec');

const MARKER_PROBE = '@ashfox:generated-';
const ADOPTION_PATH = 'packages/library/sdk/spec/adoption.json';
const AMBIENT_SPEC_PATH = 'packages/library/sdk/spec/ambient.ts';
const ENV_START = '// @ashfox:generated-start environment';
const ENV_END = '// @ashfox:generated-end environment';

/**
 * Shader targets whose generated blocks are mandatory (#356 sky & terrain-array,
 * #361 water optics, #362 global rain wetness adoption): removing a marker pair
 * fails the gate instead of silently dropping the file from byte-parity enforcement.
 */
const REQUIRED_SHADER_BLOCKS = Object.freeze({
  'packages/library/sdk/three/adapters/v185/shaders/particleDepth.glsl': ['particleSurface'],
  'packages/library/sdk/three/adapters/v185/shaders/effect.vert.glsl': ['effect'],
  'packages/library/sdk/godot/adapters/v4/shaders/effect.gdshader': ['particleSurface', 'effect'],
  'packages/library/sdk/godot/adapters/v4/shaders/particles.gdshader': [
    'particleSurface',
    'noise',
    'particles',
    'particleIds',
    'particleQuad',
    'particleMask',
  ],
  'packages/library/sdk/godot/adapters/v4/shaders/volume.glsl': ['volume'],
  'packages/library/sdk/three/adapters/v185/shaders/worldVolume.glsl': ['volume'],
  'packages/library/sdk/three/adapters/v185/shaders/worldExposureMeter.frag.glsl': ['camera'],
  'packages/library/sdk/three/adapters/v185/shaders/worldExposureAdapt.frag.glsl': ['camera'],
  'packages/library/sdk/three/adapters/v185/shaders/worldDofLens.glsl': ['camera'],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxParticles.shader': [
    'particleSurface',
    'noise',
    'particles',
    'effect',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxVolume.shader': ['volume'],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxSsr.shader': ['ssr'],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxCamera.hlsl': ['camera'],
  'packages/library/sdk/godot/adapters/v4/shaders/ssr.glsl': ['ssr'],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_camera.gdshaderinc': ['camera'],

  'packages/library/sdk/three/adapters/v185/shaders/worldSky.frag.glsl': ['noise', 'sky'],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_sky.gdshader': ['noise', 'sky'],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldSky.shader': ['noise', 'sky'],
  'packages/library/sdk/three/adapters/v185/shaders/worldAerial.glsl': [
    'noise',
    'surface',
    'terrainPom',
    'aerial',
    'wetness',
  ],
  'packages/library/sdk/three/adapters/v185/shaders/worldFlora.glsl': ['flora'],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_terrain_arr.gdshader': [
    'noise',
    'surface',
    'terrainPom',
    'aerial',
    'wetness',
  ],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_scatter.gdshader': [
    'noise',
    'wetness',
    'aerial',
    'flora',
  ],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_foliage.gdshader': [
    'noise',
    'wetness',
    'aerial',
    'flora',
  ],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_crowd_skin.gdshader': ['noise', 'wetness'],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldTerrainArray.shader': [
    'noise',
    'surface',
    'terrainPom',
    'aerial',
    'wetness',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldFoliageMask.shader': [
    'noise',
    'wetness',
    'aerial',
    'flora',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldLeafBlock.shader': [
    'noise',
    'wetness',
    'flora',
    'aerial',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxCrowdSkin.shader': ['noise', 'wetness'],
  'packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl': [
    'noise',
    'waterOptics',
    'waterSurface',
    'wetness',
  ],
  'packages/library/sdk/three/adapters/v185/shaders/worldParticles.vert.glsl': [
    'noise',
    'particles',
    'particleIds',
    'particleQuad',
  ],
  'packages/library/sdk/three/adapters/v185/shaders/worldParticles.frag.glsl': [
    'particleIds',
    'particleMask',
  ],
  'packages/library/sdk/godot/adapters/v4/shaders/weather.gdshader': [
    'noise',
    'weather',
    'particleSurface',
    'weatherMask',
  ],
  'packages/library/sdk/three/adapters/v185/shaders/worldWeather.vert.glsl': [
    'particleSurface',
    'noise',
    'weather',
  ],
  'packages/library/sdk/three/adapters/v185/shaders/worldWeather.frag.glsl': ['weatherMask'],
  'packages/library/sdk/godot/adapters/v4/shaders/ashfox_world_water.gdshader': [
    'waterMotion',
    'noise',
    'waterOptics',
    'waterSurface',
    'wetness',
    'aerial',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader': [
    'waterMotion',
    'aerial',
  ],
  'packages/library/sdk/unity/adapters/v6/shaders/WaterKernels.hlsl': [
    'noise',
    'waterOptics',
    'waterSurface',
    'wetness',
  ],
});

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

const readAdoption = (root) => {
  const file = path.join(root, ADOPTION_PATH);
  if (!fs.existsSync(file)) return { pending: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};

const pendingSet = (adoption, engine, group) => new Set(adoption.pending?.[engine]?.[group] ?? []);

const checkStaleAdoption = (adoption, contract, requiredInterface) => {
  const errors = [];
  for (const [engine, groups] of Object.entries(adoption.pending ?? {})) {
    if (!ENGINES[engine]) errors.push(`${ADOPTION_PATH}: unknown engine '${engine}'`);
    for (const [group, symbols] of Object.entries(groups ?? {})) {
      if (group === 'interface') {
        const entries = requiredInterface[engine] ?? REQUIRED_INTERFACE_METHODS[engine] ?? [];
        const declared = new Set(entries.map((entry) => entry.method));
        for (const symbol of symbols) {
          if (!declared.has(symbol))
            errors.push(`${ADOPTION_PATH}: ${engine}.${group} lists undeclared '${symbol}'`);
        }
        continue;
      }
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

const checkSpecContract = ({ root, contract, adoption, read, output, requiredInterface }) => {
  const errors = checkStaleAdoption(adoption, contract, requiredInterface);
  errors.push(...output.errors);
  let pending = 0;
  for (const engine of Object.keys(ENGINES)) {
    const sources = {
      ...engineSources(root, engine, read, output),
      emitted: output.shaders[engine],
    };
    for (const [group, entry] of Object.entries(contract)) {
      const { kind, symbols } = entry;
      const staged = pendingSet(adoption, engine, group);
      const keys = kind === 'key' ? boundTuningKeys(sources, entry, root) : null;
      for (const key of output.surface?.[engine]?.[group] ?? []) keys.add(key);
      // Whole-table projections must match every row of the spec in executable output.
      if (engine === 'unity' && entry.unityProjection) {
        const prefix = ' ' + entry.source + ' = JsonUtility.FromJson<';
        const rows = output.files.unity.flatMap(({ content, code }) => {
          const lines = content.split('\n');
          return code.split('\n').flatMap((line, i) => (line.includes(prefix) ? [lines[i]] : []));
        });
        const expected = '(' + JSON.stringify(JSON.stringify(entry.unityProjection)) + ');';
        if (rows.length !== 1 || !rows[0].endsWith(expected))
          errors.push('unity: expected one exact ' + entry.source + ' projection');
        else for (const key of symbols) keys.add(key);
      }
      if (engine === 'godot' && entry.godotProjection) {
        const prefix = `const ${entry.source} := `;
        const rows = output.files.godot.flatMap(({ content, code }) => {
          const lines = content.split('\n');
          return code.split('\n').flatMap((line, i) => (line.startsWith(prefix) ? [lines[i]] : []));
        });
        if (rows.length !== 1 || rows[0] !== prefix + JSON.stringify(entry.godotProjection)) {
          errors.push(`godot: expected one exact ${entry.source} projection`);
        } else {
          for (const key of symbols) keys.add(key);
        }
      }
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

const readStdFromRoot = (root) => (logicalPath) => {
  if (!logicalPath.startsWith('library/std/')) return undefined;
  const full = path.join(root, 'packages', logicalPath);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
};

const checkGeneratedEnvironment = ({ root, write }) => {
  const specFile = path.join(root, AMBIENT_SPEC_PATH);
  const hasStd = fs.existsSync(path.join(root, 'packages/library/std/core/index.ashfox'));
  if (root !== REPO_ROOT && (!fs.existsSync(specFile) || !hasStd))
    return { errors: [], written: [], blockFiles: 0 };
  const fail = (msg, blockFiles = 0) => ({
    errors: [`${AMBIENT_SPEC_PATH}: ${msg}`],
    written: [],
    blockFiles,
  });
  if (!fs.existsSync(specFile)) return fail('required environment target is missing');
  const text = fs.readFileSync(specFile, 'utf8');
  const startIdx = text.indexOf(ENV_START);
  const endIdx = text.indexOf(ENV_END);
  if (startIdx < 0 || endIdx < startIdx)
    return fail("required generated 'environment' block is missing");
  const { projectSdkEnvironment } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/compiler/world/ambientDesign.ts'),
  );
  const block = `${ENV_START}\n// prettier-ignore\nexport const environment = ${JSON.stringify(projectSdkEnvironment(readStdFromRoot(root)))} as const;\n${ENV_END}`;
  const next = `${text.slice(0, startIdx)}${block}${text.slice(endIdx + ENV_END.length)}`;
  if (next === text) return { errors: [], written: [], blockFiles: 1 };
  if (!write)
    return fail('generated environment block drifted; run npm run check:sdk-parity -- --write', 1);
  fs.writeFileSync(specFile, next);
  delete require.cache[specFile];
  return { errors: [], written: [AMBIENT_SPEC_PATH], blockFiles: 1 };
};

/** Runs both parity checks; `sourceReads` counts distinct engine files scanned for bindings. */
const runSdkParity = (options = {}) => {
  const root = options.root ?? REPO_ROOT;
  const envBlock = checkGeneratedEnvironment({ root, write: options.write === true });
  const emitter = options.emitter ?? loadTs('packages/library/sdk/shader-core/emit.ts');
  const contract = options.contract ?? loadSpecContract();
  const adoption = readAdoption(root);
  const blocks = checkGeneratedBlocks({
    root,
    write: options.write === true,
    emitter,
  });
  const required = checkRequiredBlocks(
    root,
    options.requiredBlocks ?? (root === REPO_ROOT ? REQUIRED_SHADER_BLOCKS : {}),
  );
  const requiredInterface =
    options.requiredInterface ?? (root === REPO_ROOT ? REQUIRED_INTERFACE_METHODS : {});
  const output = emittedSdkOutputs(root);
  const read = createSourceReader();
  const spec = checkSpecContract({
    root,
    contract,
    adoption,
    read,
    output,
    requiredInterface,
  });
  const iface = checkInterfaceMethods({
    emittedFiles: output.files,
    requiredInterface,
    adoption,
    adoptionPath: ADOPTION_PATH,
    pendingSet,
  });
  return {
    errors: [...envBlock.errors, ...blocks.errors, ...required, ...spec.errors, ...iface.errors],
    written: [...envBlock.written, ...blocks.written],
    blockFiles: envBlock.blockFiles + blocks.blockFiles,
    pending: spec.pending + iface.pending,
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

module.exports = Object.freeze({ runSdkParity, REQUIRED_INTERFACE_METHODS });
