'use strict';

const fs = require('node:fs');
const { enableCompileCache } = require('node:module');
const { transformSync } = require('esbuild');

const REGISTERED_FLAG = Symbol.for('ashfox.tsRegister.installed');

const WRITABLE_EXPORT_SEARCH =
  'for (var name in all)\n    __defProp(target, name, { get: all[name], enumerable: true });';
const WRITABLE_EXPORT_REPLACE =
  'for (let name in all)\n    __defProp(target, name, { get: all[name], set: (v) => __defProp(target, name, { value: v, writable: true, enumerable: true, configurable: true }), enumerable: true, configurable: true });';
const WRITABLE_COPY_SEARCH =
  '__defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });';
const WRITABLE_COPY_REPLACE =
  '__defProp(to, key, { get: () => from[key], set: (v) => { from[key] = v; }, enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable, configurable: true });';

const transformTypeScript = (filename) => {
  if (filename.endsWith('.d.ts')) return '';
  const source = fs.readFileSync(filename, 'utf8');
  const result = transformSync(source, {
    loader: filename.endsWith('.tsx') ? 'tsx' : 'ts',
    format: 'cjs',
    target: 'node24',
    platform: 'node',
    sourcemap: 'inline',
    sourcefile: filename,
    jsx: 'automatic',
  });
  return result.code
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
};

register();

module.exports = Object.freeze({ register });
