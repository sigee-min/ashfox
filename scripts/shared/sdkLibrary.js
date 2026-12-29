'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles } = require('./index');

const BEVY_EMITTER_PATH = 'packages/engine-core/src/sdk/bevy/index.ts';

const SDK_TEXT_EXTENSIONS = Object.freeze(['.glsl']);
const SDK_BUNDLE_EXTENSIONS = Object.freeze(['.ts', ...SDK_TEXT_EXTENSIONS]);
const SDK_TEXT_LOADERS = Object.freeze({ '.glsl': 'text' });
const PUBLIC_SDK_DIRS = Object.freeze(['content', 'language', 'shader-core', 'spec', 'three']);

/** Sibling files a bundled Three.js world player fetches at runtime. */
const threeRuntimePaths = (root) => {
  const basis = path.join(root, 'node_modules/three/examples/jsm/libs/basis');
  return {
    'basis_transcoder.js': path.join(basis, 'basis_transcoder.js'),
    'basis_transcoder.wasm': path.join(basis, 'basis_transcoder.wasm'),
    'ashfox-voxel.wasm': path.join(
      root,
      'packages/library/sdk/voxel-core/generated/ashfox-voxel.wasm',
    ),
  };
};

const readText = (filename) => fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n');

const readBevyAllowlist = (repoRoot) => {
  const source = readText(path.join(repoRoot, BEVY_EMITTER_PATH));
  const match = /BEVY_WORKSPACE_FILES[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\);/u.exec(source);
  if (!match) {
    throw new Error(`Missing BEVY_WORKSPACE_FILES allowlist in ${BEVY_EMITTER_PATH}`);
  }
  return [...match[1].matchAll(/'([^']+)'/gu)].map((m) => m[1]);
};

/** Collects raw source files under the public SDK trees (`content`, `language`, `shader-core`, `spec`, `three`). */
const loadSdkLibraryBundle = (repoRoot) => {
  const sdkRoot = path.join(repoRoot, 'packages/library/sdk');
  const entries = {};
  if (!fs.existsSync(sdkRoot)) return entries;
  for (const dirName of PUBLIC_SDK_DIRS) {
    const dir = path.join(sdkRoot, dirName);
    if (!fs.existsSync(dir)) continue;
    for (const { relative, fullPath } of collectDirectoryFiles(dir, {
      extensions: SDK_BUNDLE_EXTENSIONS,
    })) {
      entries[`${dirName}/${relative.replace(/\\/g, '/')}`] = readText(fullPath);
    }
  }
  return entries;
};

const addBevyAllowlist = (repoRoot, entries) => {
  const bevyRoot = path.join(repoRoot, 'packages/library/sdk/bevy');
  if (!fs.existsSync(bevyRoot)) return;
  for (const rel of readBevyAllowlist(repoRoot)) {
    const fullPath = path.join(bevyRoot, rel);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing allowlisted Bevy SDK file: packages/library/sdk/bevy/${rel}`);
    }
    entries[path.posix.join('bevy', rel)] = readText(fullPath);
  }
};

function readSimulationModules(repoRoot) {
  const emitter = readText(path.join(repoRoot, 'packages/engine-core/src/sdk/three/index.ts'));
  const list = /SIMULATION_MODULES = Object.freeze\(\[([\s\S]*?)\]\)/u.exec(emitter);
  if (!list) throw new Error('Missing simulation module list');
  return [...list[1].matchAll(/'([^']+)'/gu)].map((m) => m[1]);
}

// Keep compilation out of registration and non-SDK commands. The CLI serializes
// both properties together, and the test host reads them on its first Three emit.
function simulationProducts(repoRoot, files) {
  const ts = require('typescript');
  const { buildSync } = require('esbuild');
  const root = path.join(repoRoot, 'packages/library/sdk');
  const result = buildSync({
    absWorkingDir: root,
    stdin: {
      contents: files.map((f) => "export * from './" + f + "';").join('\n'),
      loader: 'ts',
      resolveDir: root,
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    minify: true,
  });
  const program = ts.createProgram(
    files.map((f) => path.join(root, f)),
    {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      allowImportingTsExtensions: true,
      types: [],
      skipLibCheck: true,
      declaration: true,
      emitDeclarationOnly: true,
    },
  );
  const checker = program.getTypeChecker();
  const names = new Set();
  for (const file of files) {
    const source = program.getSourceFile(path.join(root, file));
    for (const symbol of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
      const target =
        symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      names.add((target.flags & ts.SymbolFlags.Value ? '' : 'type ') + symbol.name);
    }
  }
  const declarations = [];
  const output = program.emit(undefined, (_file, text) => {
    const source = ts.createSourceFile('simulation.d.mts', text, ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) continue;
      declarations.push(
        statement
          .getFullText()
          .replace(/^export /m, '')
          .replace(/import\("\.[^"]+"\)\./gu, ''),
      );
    }
  });
  if (output.emitSkipped || output.diagnostics.length)
    throw new Error(
      output.diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('\n'),
    );
  declarations.push('\nexport { ' + [...names].sort().join(', ') + ' };\n');
  return {
    'ashfox-simulation.mjs': result.outputFiles[0].text,
    'ashfox-simulation.d.mts': declarations.join(''),
  };
}

/** Distribution bundle for CLI and runtime packages: public SDKs and the allowlisted Bevy workspace. */
const loadPublishedLibraryBundle = (repoRoot) => {
  const entries = loadSdkLibraryBundle(repoRoot);
  addBevyAllowlist(repoRoot, entries);
  const files = readSimulationModules(repoRoot);
  // Only the compiled module owns these sources in the published bundle.
  for (const file of files) delete entries[file];
  let simulation;
  for (const key of ['ashfox-simulation.mjs', 'ashfox-simulation.d.mts'])
    Object.defineProperty(entries, key, {
      enumerable: true,
      get() {
        return (simulation ??= simulationProducts(repoRoot, files))[key];
      },
    });
  return entries;
};

const registerSdkTextExtensions = (repoRoot) => {
  const extensions = require.extensions;
  for (const ext of SDK_TEXT_EXTENSIONS) {
    if (!extensions[ext]) {
      extensions[ext] = (mod, filename) => {
        mod.exports = readText(filename);
      };
    }
  }
  if (!globalThis.ASHFOX_SDK_LIBRARY && repoRoot) {
    globalThis.ASHFOX_SDK_LIBRARY = loadPublishedLibraryBundle(repoRoot);
  }
};

module.exports = Object.freeze({
  threeRuntimePaths,
  SDK_TEXT_EXTENSIONS,
  SDK_TEXT_LOADERS,
  loadSdkLibraryBundle,
  loadPublishedLibraryBundle,
  registerSdkTextExtensions,
});
