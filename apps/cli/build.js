'use strict';

const path = require('node:path');
const fs = require('node:fs');
const zlib = require('node:zlib');
const esbuild = require('esbuild');
const { buildCatalogue } = require('../../scripts/skill/build');
const { version: productVersion } = require('../../package.json');
const { collectDirectoryFiles } = require('../../scripts/shared');
const {
  loadPublishedLibraryBundle,
  sdkShaders,
  threeRuntimePaths,
} = require('../../scripts/shared/sdkLibrary');

const repoRoot = path.resolve(__dirname, '../..');
const distOutPath = path.join(__dirname, 'dist/ashfox.cjs');

const loadLibraryCatalog = () => {
  const entries = {};
  for (const provider of require('@ashfox/engine-core/exports/providers').providers) {
    const directory = path.join(repoRoot, 'packages', provider.root);
    for (const { relative, fullPath } of collectDirectoryFiles(directory, {
      extensions: ['.ashfox'],
    })) {
      entries[provider.name + '/' + relative.slice(0, -'.ashfox'.length)] = fs.readFileSync(
        fullPath,
        'utf8',
      );
    }
  }
  return entries;
};

const commandGlobals = (version = productVersion) => ({
  ASHFOX_VERSION: version,
  ASHFOX_LAUNCHER: fs.readFileSync(path.join(__dirname, 'src/upgrade/launcher.cjs'), 'utf8'),
  ASHFOX_STARTER: require('../../scripts/release/project').projectFiles(repoRoot),
  ASHFOX_DOCS: zlib.deflateRawSync(JSON.stringify(buildCatalogue(version))).toString('base64'),
  ASHFOX_LIBRARY_CATALOG: loadLibraryCatalog(),
});

const observerBundle = async () => {
  const result = await esbuild.build({
    entryPoints: [path.resolve(__dirname, '../../packages/render-core/src/observation/browser.ts')],
    bundle: true,
    platform: 'browser',
    target: 'es2020',
    format: 'iife',
    globalName: 'AshfoxObserver',
    plugins: [sdkShaders],
    write: false,
    minify: true,
  });
  return result.outputFiles[0].text;
};

/** The Basis transcoder of the installed Three.js, with its notice. */
const threeTranscoderFiles = () => {
  const files = threeRuntimePaths(repoRoot);
  const read = (name, encoding) => fs.readFileSync(files[name], encoding);
  return [
    { fileName: 'basis_transcoder.js', content: read('basis_transcoder.js', 'utf8') },
    { fileName: 'basis_transcoder.wasm', content: read('basis_transcoder.wasm') },
    {
      fileName: 'THIRD_PARTY_NOTICES.basis-transcoder.md',
      content: fs.readFileSync(
        path.join(path.dirname(files['basis_transcoder.js']), 'README.md'),
        'utf8',
      ),
    },
  ];
};

const loadKtx2EncoderBundle = () => {
  const pkgRoot = path.join(repoRoot, 'node_modules/ktx2-encoder');
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
  const encoderId = `${pkg.name}@${pkg.version}`;
  const jsRaw = fs.readFileSync(path.join(pkgRoot, 'dist/basis/basis_encoder.js'), 'utf8');
  const wasmRaw = fs.readFileSync(path.join(pkgRoot, 'dist/basis/basis_encoder.wasm'));
  const jsB64 = zlib.deflateRawSync(Buffer.from(jsRaw, 'utf8'), { level: 9 }).toString('base64');
  const wasmB64 = zlib.deflateRawSync(wasmRaw, { level: 9 }).toString('base64');
  const notice = [
    fs.readFileSync(path.join(pkgRoot, 'LICENSE'), 'utf8'),
    fs.readFileSync(path.join(pkgRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
  ].join('\n---\n');
  // Function body stays lazily parsed by V8 so commands like `ashfox --help` pay zero inflate/WASM cost.
  const lazyLoaderExpr =
    `(() => { const z = require('node:zlib'); return { encoderId: ${JSON.stringify(encoderId)}, ` +
    `jsText: z.inflateRawSync(Buffer.from(${JSON.stringify(jsB64)}, 'base64')).toString('utf8'), ` +
    `wasmBinary: new Uint8Array(z.inflateRawSync(Buffer.from(${JSON.stringify(wasmB64)}, 'base64'))), ` +
    `notice: ${JSON.stringify(notice)} }; })`;
  const [tcJs, tcWasm, tcNotice] = threeTranscoderFiles();
  const tcWasmB64 = zlib.deflateRawSync(tcWasm.content, { level: 9 }).toString('base64');
  const lazyTranscoderExpr =
    `(() => { const z = require('node:zlib'); return [ ` +
    `{ fileName: ${JSON.stringify(tcJs.fileName)}, content: ${JSON.stringify(tcJs.content)} }, ` +
    `{ fileName: ${JSON.stringify(tcWasm.fileName)}, content: new Uint8Array(z.inflateRawSync(Buffer.from(${JSON.stringify(tcWasmB64)}, 'base64'))) }, ` +
    `{ fileName: ${JSON.stringify(tcNotice.fileName)}, content: ${JSON.stringify(tcNotice.content)} } ]; })`;
  return { lazyLoaderExpr, lazyTranscoderExpr, notice };
};

const buildCli = async (output = distOutPath, version = productVersion) => {
  if (
    output === distOutPath &&
    process.env.ASHFOX_CLI_PREBUILT === '1' &&
    fs.existsSync(distOutPath)
  ) {
    return;
  }
  const ktx2 = loadKtx2EncoderBundle();
  const voxel = fs.readFileSync(threeRuntimePaths(repoRoot)['ashfox-voxel.wasm']);
  const devViewer = await esbuild.build({
    stdin: {
      contents: "import { mountDevViewer } from '@ashfox/render-core'; mountDevViewer();",
      resolveDir: path.resolve(__dirname, '../../packages/render-core'),
      loader: 'ts',
    },
    bundle: true,
    platform: 'browser',
    target: 'es2020',
    format: 'iife',
    globalName: 'AshfoxDevViewer',
    plugins: [sdkShaders],
    write: false,
    minify: true,
  });
  // Keep the installed file self-contained. Parse the SDK and browser payloads only
  // on first access, so source-only commands never initialize them.
  const assets = {
    ASHFOX_OBSERVER_BUNDLE: await observerBundle(),
    ASHFOX_DEV_VIEWER_BUNDLE: devViewer.outputFiles[0].text,
    ASHFOX_SDK_LIBRARY: loadPublishedLibraryBundle(repoRoot),
  };
  const loaders = Object.entries(assets).map(([key, value]) => {
    const bytes = zlib.deflateRawSync(JSON.stringify(value)).toString('base64');
    return `get ${key}() {
      const value = JSON.parse(require('node:zlib').inflateRawSync(Buffer.from('${bytes}', 'base64')));
      Object.defineProperty(this, '${key}', {value});
      return value;
    }`;
  });
  const tempOutPath = `${output}.tmp.${process.pid}`;
  fs.mkdirSync(path.dirname(output), { recursive: true });
  esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'src/main.ts')],
    outfile: tempOutPath,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    define: {
      ...Object.fromEntries(
        Object.entries(commandGlobals(version)).map(([key, value]) => [key, JSON.stringify(value)]),
      ),
      ...Object.fromEntries(Object.keys(assets).map((key) => [key, '__ashfoxAssets.' + key])),
      ASHFOX_LOAD_KTX2_ENCODER: '__ashfoxLoadKtx2Encoder',
      ASHFOX_LOAD_VOXEL_MODULE: '__ashfoxLoadVoxelModule',
      ASHFOX_LOAD_THREE_TRANSCODER: '__ashfoxLoadThreeTranscoder',
    },
    banner: {
      js:
        `#!/usr/bin/env node\n/*\n${ktx2.notice.replaceAll('*/', '* /')}\n*/\n` +
        `const __ashfoxAssets = {${loaders.join(',')}};\n` +
        `const __ashfoxLoadVoxelModule = () => require('node:zlib').inflateRawSync(Buffer.from('${zlib.deflateRawSync(voxel).toString('base64')}', 'base64'));\n` +
        `const __ashfoxLoadKtx2Encoder = ${ktx2.lazyLoaderExpr};\n` +
        `const __ashfoxLoadThreeTranscoder = ${ktx2.lazyTranscoderExpr};\n`,
    },
  });
  fs.chmodSync(tempOutPath, 0o755);
  fs.renameSync(tempOutPath, output);
};

if (require.main === module) buildCli();
module.exports = Object.freeze({ buildCli, commandGlobals, observerBundle, threeTranscoderFiles });
