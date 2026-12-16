'use strict';

/**
 * Engine source scanning, tuning-key/uniform binding detection, and emitted
 * SDK inspection for the cross-engine SDK parity gate.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  IDENT,
  addAliasKeyAccesses,
  addCSharpParameterKeys,
  addDerivedSpecKeys,
  escapeRegExp,
  sourceAliases,
  stripComments,
  threeProjections,
} = require('./sdkParitySources');
const { requireViaTsRegister } = require('./sdkParitySpec');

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

const HOST_FILE_EXTENSIONS = new Set(['.ts', '.gd', '.cs']);
const GENERATOR_ENTRYPOINT = 'packages/engine-core/src/sdk/index.ts';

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

// Shared native bindings count only for targets emitting both blocks.
const emittedBindings = (root, engine, output, read) => {
  const file = path.join(root, 'packages/engine-core/src/sdk/shaderDefines.ts');
  if (engine === 'three' || !fs.existsSync(file)) return '';
  const { waterDefines, wetnessDefines } = requireViaTsRegister(file);
  const water = waterDefines(engine),
    wet = wetnessDefines(engine);
  const shaders = output.shaders[engine];
  if (!water || !wet || !shaders.includes(water)) return '';
  if (engine === 'unity') return shaders.includes(wet) ? read(file).code : '';
  const files = output.files.godot;
  return embeddedShader(files, 'SSR_RECEIVER').includes(water) &&
    embeddedShader(files, 'ASHFOX_TERRAIN_ARRAY_SHADER').includes(wet)
    ? read(file).code
    : '';
};

const embeddedShader = (files, name) => {
  const line = files
    .find((f) => f.fileName === 'ashfox_runtime.gd')
    ?.content.split('\n')
    .find((l) => l.startsWith('const ' + name + ' := '));
  return line ? JSON.parse(line.slice(line.indexOf(':= ') + 3)) : '';
};

const engineSources = (root, engine, read, output) => {
  const corpus = (dir) => {
    const files = walkFiles(path.join(root, dir));
    const views = files.map(read);
    const shaderText = views.filter((_, i) => SHADER_FILE_EXTENSIONS.has(path.extname(files[i])));
    return {
      text: views.map((view) => view.text).join('\n'),
      code: views.map((view) => view.code).join('\n'),
      files: views.map(({ code }, i) => ({ code, ext: path.extname(files[i]) })),
      shader: shaderText.map((view) => view.text).join('\n'),
    };
  };
  return {
    host: engine === 'three' ? output.three : undefined,
    generators: corpus(ENGINES[engine].generators),
    shared: emittedBindings(root, engine, output, read),
    library: corpus(`packages/library/sdk/${engine}`),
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
  addAliasKeyAccesses(sources.shared, sourceAliases(sources.shared, source), bound);
  for (const { code, ext } of sources.library.files) {
    addAliasKeyAccesses(code, sourceAliases(code, source, specType), bound);
    if (ext === '.cs' && specType) addCSharpParameterKeys(code, specType, bound);
  }
  addDerivedSpecKeys(root, library, specFile, source, sources.host, bound);
  const projection = new RegExp(
    `\\bpickKnownKeys\\s*\\(\\s*${escapeRegExp(source)}\\s*,\\s*(${IDENT})\\s*\\)`,
    'g',
  );
  for (const match of generators.matchAll(projection)) {
    for (const key of objectLiteralKeys(library, match[1])) bound.add(key);
  }
  return bound;
};

const surfaceKeys = (root, engine, files, three) => {
  const core = path.join(root, 'packages/library/sdk/shader-core');
  if (!fs.existsSync(path.join(core, 'surface.core.glsl'))) return {};
  const source = fs.readFileSync(path.join(core, 'surface.core.glsl'), 'utf8');
  const { emitShaderCore } = requireViaTsRegister(path.join(core, 'emit.ts'));
  const dialect = ENGINES[engine].dialect;
  const kernel = emitShaderCore('surface', source, dialect);
  const reads = { surfaceTuning: new Set() };
  if (engine === 'three') {
    const expected = stripComments(kernel, '.glsl').code.trim();
    if (
      !expected ||
      !three?.shaders.some((shader) => stripComments(shader, '.glsl').code.includes(expected))
    )
      return {};
  } else if (!nativeSurfaceBound(root, engine, files, reads, kernel, dialect)) return {};
  const glsl = stripComments(source, '.glsl').code;
  for (const [, key] of glsl.matchAll(/\bashfoxSurfaceTuning\((\w+)\)/g))
    reads.surfaceTuning.add(key);
  return reads;
};

const nativeSurfaceBound = (root, engine, files, reads, kernel, dialect) => {
  const entry = path.join(root, 'packages/engine-core/src/sdk/nativeSurface.ts');
  if (!fs.existsSync(entry)) return false;
  const { nativeSurface } = requireViaTsRegister(entry);
  const spec = path.join(root, 'packages/library/sdk/spec');
  const { SURFACE_CLASSES, SURFACE_TUNING } = requireViaTsRegister(path.join(spec, 'surface.ts'));
  const { WORLD_FACE_EDGE } = requireViaTsRegister(path.join(spec, 'worldManifest.ts'));

  const track = (group, value) =>
    new Proxy(
      { ...value },
      {
        get(row, key) {
          (reads[group] ??= new Set()).add(key);
          return row[key];
        },
      },
    );
  const classes = Object.fromEntries(
    Object.entries(SURFACE_CLASSES).map(([name, row]) => [
      name,
      track('surfaceClassProperties', row),
    ]),
  );
  const host = nativeSurface(
    dialect,
    track('surfaceTuning', SURFACE_TUNING),
    track('faceEdge', WORLD_FACE_EDGE),
    track('surfaceClasses', classes),
  );
  const outputs =
    engine === 'unity'
      ? ['AshfoxWorldTerrainArray.shader', 'AshfoxWorldLeafBlock.shader'].map(
          (name) => files.find((f) => f.fileName === name)?.content ?? '',
        )
      : ['ASHFOX_TERRAIN_ARRAY_SHADER', 'ASHFOX_WORLD_SCATTER_SHADER'].map((name) =>
          embeddedShader(files, name),
        );
  const flat = (text) => text.replace(/^ +/gm, '');
  return outputs.every((text) => text.includes(host) && flat(text).includes(flat(kernel)));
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
 * Comment-free shader text and host-code views each engine's normal generator
 * entrypoint actually emits. Shader declarations are read only from emitted
 * shader files; required cross-engine public interface declarations are read
 * only from emitted host runtime/actor files (`.ts`, `.gd`, `.cs`) with both
 * comments and string literals blanked. A root without the entrypoint file or
 * its `generateRuntimeSdk` export is reported as an error naming the generator
 * source and emits nothing (fail closed); a generator that throws is reported
 * as an error and also emits nothing.
 */
const emittedSdkOutputs = (root) => {
  const entry = path.join(root, GENERATOR_ENTRYPOINT);
  const shaders = Object.fromEntries(Object.keys(ENGINES).map((engine) => [engine, '']));
  const files = Object.fromEntries(Object.keys(ENGINES).map((engine) => [engine, []]));
  if (!fs.existsSync(entry)) {
    return {
      shaders,
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`],
    };
  }
  const errors = [];
  const surface = {};
  let generateRuntimeSdk, three;
  try {
    ({ generateRuntimeSdk } = requireViaTsRegister(entry));
    if (typeof generateRuntimeSdk !== 'function')
      throw new Error('SDK generator source is missing generateRuntimeSdk');
  } catch (error) {
    return {
      shaders,
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: ${error.message}`],
    };
  }
  for (const engine of Object.keys(ENGINES)) {
    try {
      const emitted = generateRuntimeSdk(engine);

      shaders[engine] = emitted
        .filter((file) => SHADER_FILE_EXTENSIONS.has(path.extname(file.fileName)))
        .map((file) => stripComments(file.content, path.extname(file.fileName)).text)
        .join('\n');
      files[engine] = emitted
        .filter((file) => HOST_FILE_EXTENSIONS.has(path.extname(file.fileName)))
        .map((file) => ({
          fileName: file.fileName,
          content: file.content,
          code: stripComments(file.content, path.extname(file.fileName)).code,
        }));
      if (engine === 'three')
        three = threeProjections(files.three.find((f) => f.fileName === 'ashfox-three.ts'));
      surface[engine] = surfaceKeys(root, engine, emitted, three);
    } catch (error) {
      errors.push(`${engine}: SDK generator failed: ${error.message}`);
    }
  }
  return { shaders, files, errors, surface, three };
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

module.exports = Object.freeze({
  ENGINES,
  boundTuningKeys,
  emittedSdkOutputs,
  engineSources,
  uniformBound,
  walkFiles,
});
