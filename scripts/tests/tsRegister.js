'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { enableCompileCache } = require('node:module');
const { transform, transformSync } = require('esbuild');
const { SDK_TEXT_EXTENSIONS, loadPublishedLibraryBundle } = require('../shared/sdkLibrary');

const REGISTERED_FLAG = Symbol.for('ashfox.tsRegister.installed');

const WRITABLE_EXPORT_SEARCH =
  'for (var name in all)\n    __defProp(target, name, { get: all[name], enumerable: true });';
const WRITABLE_EXPORT_REPLACE =
  'for (let name in all)\n    __defProp(target, name, { get: all[name], set: (v) => __defProp(target, name, { value: v, writable: true, enumerable: true, configurable: true }), enumerable: true, configurable: true });';
const WRITABLE_COPY_SEARCH =
  '__defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });';
const WRITABLE_COPY_REPLACE =
  '__defProp(to, key, { get: () => from[key], set: (v) => { from[key] = v; }, enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable, configurable: true });';

const options = (filename) => ({
  loader: filename.endsWith('.tsx') ? 'tsx' : 'ts',
  format: 'cjs',
  target: 'node24',
  platform: 'node',
  sourcemap: 'inline',
  sourcefile: filename,
  jsx: 'automatic',
});

// Transform each engine module once for the pool. Workers still evaluate their
// own CommonJS modules and expose the same writable exports for mocks.
const engine = path.resolve(__dirname, '../../packages/engine-core/src');
const prepareEngineModules = async () => {
  const root = process.env.ASHFOX_FIXTURE_CACHE_DIR;
  if (!root) return;
  // Engine, CLI and capture run sequentially in one fresh shard directory.
  // Publish the transformation only after every module is written.
  const ready = path.join(root, 'modules-' + process.env.ASHFOX_FIXTURE_COMPILER_HASH);
  if (fs.existsSync(ready)) {
    process.env.ASHFOX_ENGINE_MODULES = ready;
    return;
  }
  const dir = fs.mkdtempSync(path.join(root, 'modules-'));
  const files = fs
    .readdirSync(engine, { recursive: true })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  for (let i = 0; i < files.length; i += 32) {
    await Promise.all(
      files.slice(i, i + 32).map(async (rel) => {
        const filename = path.join(engine, rel);
        const result = await transform(fs.readFileSync(filename, 'utf8'), options(filename));
        const dest = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, result.code);
      }),
    );
  }
  fs.renameSync(dir, ready);
  process.env.ASHFOX_ENGINE_MODULES = ready;
};

const transformTypeScript = (filename) => {
  if (filename.endsWith('.d.ts')) return '';
  const dir = process.env.ASHFOX_ENGINE_MODULES;
  const code =
    dir && filename.startsWith(engine + path.sep) && filename.endsWith('.ts')
      ? fs.readFileSync(path.join(dir, path.relative(engine, filename)), 'utf8')
      : transformSync(fs.readFileSync(filename, 'utf8'), options(filename)).code;
  return code
    .replace(WRITABLE_EXPORT_SEARCH, WRITABLE_EXPORT_REPLACE)
    .replace(WRITABLE_COPY_SEARCH, WRITABLE_COPY_REPLACE);
};

const register = () => {
  if (typeof enableCompileCache === 'function') {
    enableCompileCache(process.env.NODE_COMPILE_CACHE || undefined);
  }
  const extensions = require.extensions;
  if (extensions[REGISTERED_FLAG]) return;
  extensions[REGISTERED_FLAG] = true;
  const compileTs = (module, filename) => {
    module._compile(transformTypeScript(filename), filename);
  };
  extensions['.ts'] = compileTs;
  extensions['.tsx'] = compileTs;
  const compileTextAsset = (module, filename) => {
    module._compile(
      `module.exports = ${JSON.stringify(fs.readFileSync(filename, 'utf8'))};`,
      filename,
    );
  };
  for (const ext of SDK_TEXT_EXTENSIONS) {
    extensions[ext] = compileTextAsset;
  }
  // Some suites compile structures directly through engine-core.
  require('../../packages/asset-build/src/bundle/voxelModule');
  if (globalThis.ASHFOX_SDK_LIBRARY === undefined) {
    const repoRoot = path.resolve(__dirname, '../..');
    globalThis.ASHFOX_SDK_LIBRARY = loadPublishedLibraryBundle(repoRoot);
  }
};

register();

module.exports = Object.freeze({ register, prepareEngineModules });
