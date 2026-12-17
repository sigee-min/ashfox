'use strict';

/**
 * Engine source scanning, portable manifest key binding detection, and emitted
 * SDK inspection for the SDK parity gate.
 */

const fs = require('node:fs');
const path = require('node:path');
const { addAliasKeyAccesses, sourceAliases, stripComments } = require('./sdkParitySources');
const { requireViaTsRegister } = require('./sdkParitySpec');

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

const HOST_FILE_EXTENSIONS = new Set(['.ts', '.gd', '.cs']);
const GENERATOR_ENTRYPOINT = 'packages/engine-core/src/sdk/index.ts';

const walkFiles = (dir, extensions = ENGINE_FILE_EXTENSIONS) => {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full, extensions));
    else if (extensions.has(path.extname(entry.name))) files.push(full);
  }
  return files;
};

const engineSources = (root, engine, read) => {
  const corpus = (dir) => {
    const files = walkFiles(path.join(root, dir), HOST_FILE_EXTENSIONS);
    const views = files.map(read);
    return {
      code: views.map((view) => view.code).join('\n'),
      files: views.map(({ code }) => code),
    };
  };
  return {
    generators: corpus(ENGINES[engine].generators),
    library: corpus(`packages/library/sdk/${engine}`),
  };
};

/**
 * Required spec keys an engine binds from `source`: member accesses on the
 * constant or on aliases assigned from it in generator or library host code.
 * Only `code` views are searched, so comments and string literals never count.
 */
const boundTuningKeys = (sources, { source, specType }) => {
  const generators = sources.generators.code;
  const bound = new Set();
  addAliasKeyAccesses(generators, sourceAliases(generators, source), bound);
  for (const code of sources.library.files) {
    addAliasKeyAccesses(code, sourceAliases(code, source, specType), bound);
  }
  return bound;
};

/**
 * Host-code views each engine's normal generator entrypoint actually emits.
 * A root without the entrypoint file or its `generateRuntimeSdk` export fails
 * closed with an error naming the generator source; a throwing generator is
 * reported as an error and emits nothing.
 */
const emittedSdkOutputs = (root) => {
  const entry = path.join(root, GENERATOR_ENTRYPOINT);
  const files = Object.fromEntries(Object.keys(ENGINES).map((engine) => [engine, []]));
  if (!fs.existsSync(entry)) {
    return {
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`],
    };
  }
  const errors = [];
  let generateRuntimeSdk;
  try {
    ({ generateRuntimeSdk } = requireViaTsRegister(entry));
    if (typeof generateRuntimeSdk !== 'function')
      throw new Error('SDK generator source is missing generateRuntimeSdk');
  } catch (error) {
    return {
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: ${error.message}`],
    };
  }
  for (const engine of Object.keys(ENGINES)) {
    try {
      const emitted = generateRuntimeSdk(engine);
      files[engine] = emitted
        .filter((file) => HOST_FILE_EXTENSIONS.has(path.extname(file.fileName)))
        .map((file) => ({
          fileName: file.fileName,
          content: file.content,
          code: stripComments(file.content, path.extname(file.fileName)).code,
        }));
    } catch (error) {
      errors.push(`${engine}: SDK generator failed: ${error.message}`);
    }
  }
  return { files, errors };
};

module.exports = Object.freeze({
  ENGINES,
  boundTuningKeys,
  emittedSdkOutputs,
  engineSources,
  walkFiles,
});
