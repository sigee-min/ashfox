"use strict";

/**
 * Engine source scanning, tuning-key/uniform binding detection, and emitted
 * SDK inspection for the cross-engine SDK parity gate.
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  IDENT,
  addAliasKeyAccesses,
  addDerivedSpecKeys,
  escapeRegExp,
  sourceAliases,
  stripComments,
} = require("./sdkParitySources");
const { requireViaTsRegister } = require("./sdkParitySpec");

const ENGINES = Object.freeze({
  three: { dialect: "glsl", generators: "packages/engine-core/src/sdk/three" },
  godot: {
    dialect: "gdshader",
    generators: "packages/engine-core/src/sdk/godot",
  },
  unity: { dialect: "hlsl", generators: "packages/engine-core/src/sdk/unity" },
});

const ENGINE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".glsl",
  ".gd",
  ".gdshader",
  ".gdshaderinc",
  ".cs",
  ".shader",
  ".hlsl",
  ".cginc",
]);

/** Standalone shader sources: the only files whose declarations are read as shader text. */
const SHADER_FILE_EXTENSIONS = new Set([
  ".glsl",
  ".gdshader",
  ".gdshaderinc",
  ".shader",
  ".hlsl",
  ".cginc",
]);

const HOST_FILE_EXTENSIONS = new Set([".ts", ".gd", ".cs"]);
const GENERATOR_ENTRYPOINT = "packages/engine-core/src/sdk/index.ts";

const walkFiles = (dir) => {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(full));
    else if (ENGINE_FILE_EXTENSIONS.has(path.extname(entry.name)))
      files.push(full);
  }
  return files;
};

const engineSources = (root, engine, read) => {
  const corpus = (dir) => {
    const files = walkFiles(path.join(root, dir));
    const views = files.map(read);
    const shaderText = views.filter((_, i) =>
      SHADER_FILE_EXTENSIONS.has(path.extname(files[i])),
    );
    return {
      text: views.map((view) => view.text).join("\n"),
      code: views.map((view) => view.code).join("\n"),
      codes: views.map((view) => view.code),
      shader: shaderText.map((view) => view.text).join("\n"),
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
  const decl = new RegExp(
    `\\bconst\\s+${escapeRegExp(name)}(?:\\s*:\\s*[^=]+)?\\s*=\\s*\\{`,
    "g",
  );
  for (const match of code.matchAll(decl)) {
    let depth = 0;
    let segmentStart = match.index + match[0].length;
    for (let i = segmentStart - 1; i < code.length; i += 1) {
      const c = code[i];
      if (c === "{" || c === "[" || c === "(") depth += 1;
      else if (c === "}" || c === "]" || c === ")") depth -= 1;
      if (depth === 0) {
        const key = new RegExp(`^\\s*(${IDENT})\\s*:`).exec(
          code.slice(segmentStart, i),
        );
        if (key) keys.add(key[1]);
        break;
      }
      if (depth === 1 && c === ",") {
        const key = new RegExp(`^\\s*(${IDENT})\\s*:`).exec(
          code.slice(segmentStart, i),
        );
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
    "g",
  );
  for (const match of generators.matchAll(projection)) {
    for (const key of objectLiteralKeys(library, match[1])) bound.add(key);
  }
  return bound;
};

const UNIFORM_SETTERS = [
  // Godot: ShaderMaterial / RenderingServer.
  "set_shader_parameter",
  "set_shader_param",
  "material_set_param",
  "global_shader_parameter_set",
  // Unity: Material / MaterialPropertyBlock / Shader globals.
  "PropertyToID",
  "Set(?:Global)?(?:Float|Int|Integer|Vector|Color|Texture|Matrix)",
  // WebGL.
  "getUniformLocation",
].join("|");

/** Whether some match of `pattern` in `text` starts in executable code. */
const matchesFromCode = ({ text, code }, pattern) => {
  for (const match of text.matchAll(pattern)) {
    if (code[match.index] === text[match.index]) return true;
  }
  return false;
};

const DECLARATION_TYPES = "(?:float|half|int|uint|bool)[1-4]?(?:x[1-4])?";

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
  const shaders = Object.fromEntries(
    Object.keys(ENGINES).map((engine) => [engine, ""]),
  );
  const files = Object.fromEntries(
    Object.keys(ENGINES).map((engine) => [engine, []]),
  );
  if (!fs.existsSync(entry)) {
    return {
      shaders,
      files,
      errors: [
        `${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`,
      ],
    };
  }
  const errors = [];
  let generateRuntimeSdk;
  try {
    ({ generateRuntimeSdk } = requireViaTsRegister(entry));
    if (typeof generateRuntimeSdk !== "function")
      throw new Error("SDK generator source is missing generateRuntimeSdk");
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
        .filter((file) =>
          SHADER_FILE_EXTENSIONS.has(path.extname(file.fileName)),
        )
        .map(
          (file) =>
            stripComments(file.content, path.extname(file.fileName)).text,
        )
        .join("\n");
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
  return { shaders, files, errors };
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
  const end = "(?![A-Za-z0-9_$])";
  const declarations = declarationPatterns(`${id}${end}`);
  const hostBindings = [
    new RegExp(
      `\\b(?:${UNIFORM_SETTERS})\\s*\\(\\s*(?:[^,()"'\`]+,\\s*)?&?(["'\`])${id}\\1`,
      "g",
    ),
    new RegExp(`\\buniforms\\s*\\[\\s*(["'\`])${id}\\1\\s*\\]`, "g"),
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
