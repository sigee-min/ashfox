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
 *    `uniform` declaration, an HLSL scalar/vector declaration, a string
 *    literal, or an object key naming it exactly. Comments never count.
 *
 * Zero external dependencies: the TypeScript spec and emitter are loaded with
 * Node's built-in type stripping.
 */

const fs = require('node:fs');
const path = require('node:path');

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

const MARKER_PROBE = '@ashfox:generated-';
const ADOPTION_PATH = 'library/sdk/spec/adoption.json';

const loadTs = (file) => require(path.join(REPO_ROOT, file));

const loadSpecContract = () => {
  const { WORLD_ATMO_TUNING } = loadTs('library/sdk/spec/atmo.ts');
  const { WORLD_WATER_TUNING } = loadTs('library/sdk/spec/water.ts');
  const { WETNESS_TUNING, WETNESS_UNIFORMS } = loadTs('library/sdk/spec/wetness.ts');
  return {
    atmo: {
      kind: 'key',
      source: 'WORLD_ATMO_TUNING',
      symbols: Object.keys(WORLD_ATMO_TUNING),
    },
    water: {
      kind: 'key',
      source: 'WORLD_WATER_TUNING',
      symbols: Object.keys(WORLD_WATER_TUNING),
    },
    wetness: {
      kind: 'key',
      source: 'WETNESS_TUNING',
      symbols: Object.keys(WETNESS_TUNING),
    },
    wetnessUniforms: {
      kind: 'uniform',
      symbols: Object.values(WETNESS_UNIFORMS),
    },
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

const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';
const REGEX_PRECEDERS = new Set([
  '',
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '~',
  '^',
]);

/**
 * Blanks comments while keeping string literals, newlines and offsets. TypeScript
 * sources also track template literals (with nested `${}` code) and regex
 * literals so quote characters inside them never desynchronise the scan.
 */
const stripComments = (text, ext) => {
  const ts = ext === '.ts';
  const hashComments = ext === '.gd';
  const slashComments = !hashComments;
  const out = [];
  const stack = []; // 'code' frames opened by `${` inside templates track brace depth.
  let inTemplate = false;
  let lastSignificant = '';
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) out.push(text[k] === '\n' ? '\n' : ' ');
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inTemplate) {
      if (c === '\\') {
        out.push(c, next ?? '');
        i += 2;
      } else if (c === '`') {
        out.push(c);
        inTemplate = false;
        lastSignificant = '`';
        i += 1;
      } else if (c === '$' && next === '{') {
        out.push('${');
        stack.push(0);
        inTemplate = false;
        lastSignificant = '{';
        i += 2;
      } else {
        out.push(c);
        i += 1;
      }
      continue;
    }
    if (slashComments && c === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (slashComments && c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (hashComments && c === '#') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      const stop = Math.min(text.length, j + 1);
      out.push(text.slice(i, stop));
      lastSignificant = c;
      i = stop;
      continue;
    }
    if (ts && c === '`') {
      out.push(c);
      inTemplate = true;
      i += 1;
      continue;
    }
    if (ts && c === '/' && REGEX_PRECEDERS.has(lastSignificant)) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) break;
        j += 1;
      }
      const stop = Math.min(text.length, j + 1);
      out.push(text.slice(i, stop));
      lastSignificant = '/';
      i = stop;
      continue;
    }
    if (ts && stack.length > 0) {
      if (c === '{') stack[stack.length - 1] += 1;
      else if (c === '}') {
        if (stack[stack.length - 1] === 0) {
          stack.pop();
          out.push(c);
          inTemplate = true;
          i += 1;
          continue;
        }
        stack[stack.length - 1] -= 1;
      }
    }
    out.push(c);
    if (!/\s/.test(c)) lastSignificant = /[A-Za-z0-9_$)\].]/.test(c) ? 'x' : c;
    i += 1;
  }
  return out.join('');
};

const createSourceReader = () => {
  const cache = new Map();
  const reader = (file) => {
    if (!cache.has(file)) {
      cache.set(file, stripComments(fs.readFileSync(file, 'utf8'), path.extname(file)));
    }
    return cache.get(file);
  };
  reader.reads = () => cache.size;
  return reader;
};

const engineSources = (root, engine, read) => {
  const corpus = (dir) => walkFiles(path.join(root, dir)).map(read).join('\n');
  return {
    generators: corpus(ENGINES[engine].generators),
    library: corpus(`library/sdk/${engine}`),
  };
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
 * objects the generator projects the constant onto via `pickKnownKeys`.
 */
const boundTuningKeys = ({ generators, library }, source) => {
  const bound = new Set();
  const src = escapeRegExp(source);
  const aliases = new Set([source]);
  const aliasDecl = new RegExp(
    `(?<![A-Za-z0-9_$.])(${IDENT})\\s*(?::\\s*${IDENT}\\s*)?=\\s*${src}(?![A-Za-z0-9_$]|\\s*\\.)`,
    'g',
  );
  for (const match of generators.matchAll(aliasDecl)) aliases.add(match[1]);
  for (const alias of aliases) {
    const access = new RegExp(
      `(?<![A-Za-z0-9_$.])${escapeRegExp(alias)}\\s*\\.\\s*(${IDENT})`,
      'g',
    );
    for (const match of generators.matchAll(access)) bound.add(match[1]);
  }
  const projection = new RegExp(`\\bpickKnownKeys\\s*\\(\\s*${src}\\s*,\\s*(${IDENT})\\s*\\)`, 'g');
  for (const match of generators.matchAll(projection)) {
    for (const key of objectLiteralKeys(library, match[1])) bound.add(key);
  }
  return bound;
};

/** Whether `name` is bound as a uniform in shader, host or generator code. */
const uniformBound = ({ generators, library }, name) => {
  const id = escapeRegExp(name);
  const end = '(?![A-Za-z0-9_$])';
  const patterns = [
    new RegExp(`\\buniform\\s+(?:${IDENT}\\s+)*${id}${end}`),
    new RegExp(`\\b(?:float|half|int|uint|bool)[1-4]?(?:x[1-4])?\\s+${id}\\s*[;:=]`),
    new RegExp(`(["'\`])${id}\\1`),
    new RegExp(`(?:^|[{,]\\s*|\\n\\s*)${id}\\s*:(?!:)`),
  ];
  return [generators, library].some((code) => patterns.some((pattern) => pattern.test(code)));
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
  let pending = 0;
  for (const engine of Object.keys(ENGINES)) {
    const sources = engineSources(root, engine, read);
    for (const [group, { kind, source, symbols }] of Object.entries(contract)) {
      const staged = pendingSet(adoption, engine, group);
      const keys = kind === 'key' ? boundTuningKeys(sources, source) : null;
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
  const read = createSourceReader();
  const spec = checkSpecContract({
    root,
    contract,
    adoption: readAdoption(root),
    read,
  });
  return {
    errors: [...blocks.errors, ...spec.errors],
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
