// Shared harness for the runtime SDK real-product tests: a CLI build of showcase sources into a
// game pack, the generated three.js SDK with the real GLTFLoader, and the Unity C# field reader.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import ts from 'typescript';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
// The ESM build is the instance GLTFLoader imports; the SDK must share it.
export const THREE = repoRequire(path.join(REPO_ROOT, 'node_modules/three/build/three.module.js'));
const { GLTFLoader } = repoRequire('three/examples/jsm/loaders/GLTFLoader.js');

export type Source = readonly [string, string];
export type PackAsset = { kind: string; id: string; source: string; path: string };

const writeWorkspace = (
  wsDir: string,
  sources: readonly Source[],
  deps: readonly Source[],
  assets: readonly PackAsset[],
): string => {
  const all = [...sources, ...deps];
  const dirs = [...new Set(all.map(([dir]) => dir))];
  const packages = dirs.map((name) => ({
    name,
    root: `assets/${name}`,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: all
        .filter(([d]) => d === name)
        .map(([, n]) => ({
          name: path.basename(n),
          path: `${n}.ashfox`,
        })),
      modules: [],
      dependencies: [],
    },
  }));
  for (const [dir, name] of all) {
    const dest = path.join(wsDir, 'assets', dir, `${name}.ashfox`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'showcase/assets', dir, `${name}.ashfox`), dest);
  }
  const config = {
    format: 'ashfox-workspace',
    version: 2,
    name: 'sdk_real',
    packages,
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: sources.map(([dir, name]) => ({
      name,
      entry: { packageName: dir, entryName: name },
      format: 'glb',
      directory: `dist/out_${name}`,
    })),
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: false,
        audio: 'wav',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: assets.map(({ kind: _kind, ...asset }) => asset),
      },
    ],
    sdk: ['three', 'unity', 'godot'],
  };
  const wsPath = path.join(wsDir, '.ashfoxworkspace');
  fs.writeFileSync(wsPath, JSON.stringify(config));
  return wsPath;
};

export const findPackDir = (wsDir: string): string => {
  const exported = spawnSync('find', [path.join(wsDir, 'dist/game'), '-name', 'assets.json'], {
    encoding: 'utf8',
  });
  const manifests = exported.stdout.trim().split('\n').filter(Boolean);
  assert.equal(manifests.length, 1, exported.stdout);
  return path.dirname(manifests[0]!);
};

export const loadThreeSdk = (sdkDir: string) => {
  const source = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const sdkRequire = (id: string) => (id === 'three' ? THREE : repoRequire(id));
  new Function('exports', 'require', 'module', js)(mod.exports, sdkRequire, mod);
  return mod.exports.createAshfoxRuntime as (opts: Record<string, unknown>) => any;
};

// Real GLTFLoader over local files; textures are stubbed because node has no image decoder.
export const createFileLoader = () => {
  const loader = new GLTFLoader();
  loader.register(() => ({
    name: 'ashfox_test_texture_stub',
    loadTexture: () => Promise.resolve(new THREE.Texture()),
  }));
  return {
    register: (plugin: unknown) => loader.register(plugin),
    setMeshoptDecoder: (decoder: unknown) => loader.setMeshoptDecoder(decoder),
    loadAsync: async (url: string) => {
      const bytes = fs.readFileSync(url);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return loader.parseAsync(buffer, `${path.dirname(url)}/`);
    },
  };
};

export const fileFetch = async (url: string) => {
  const ok = fs.existsSync(url);
  return {
    ok,
    status: ok ? 200 : 404,
    json: async () => JSON.parse(fs.readFileSync(url, 'utf8')),
    arrayBuffer: async () => {
      const b = fs.readFileSync(url);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
};

/** `[Serializable]` C# field names of one class in the generated Unity runtime. */
export const unityFields = (cs: string, className: string): string[] => {
  const start = cs.indexOf(`public sealed class ${className}`);
  assert.ok(start >= 0, className);
  const body = cs.slice(cs.indexOf('{', start) + 1, cs.indexOf('}', start));
  return [...body.matchAll(/public [\w<>[\]]+ (\w+)(?: =[^;]*)?;/g)].map((m) => m[1]!);
};

/** Every string key of a real manifest entry has a Unity `AshfoxAssetEntry` field. */
export const assertUnityEntryKeys = (
  entryFields: readonly string[],
  kind: string,
  entry: Record<string, unknown>,
): void => {
  for (const key of Object.keys(entry).filter((k) => typeof entry[k] === 'string')) {
    if (key !== 'coordinateSystem')
      assert.ok(entryFields.includes(key), `Unity AshfoxAssetEntry drops ${kind}.${key}`);
  }
};

/** Builds `sources` (plus `deps`) into one game pack and hands its directories to `check`. */
export const withRealPack = async (
  sources: readonly Source[],
  deps: readonly Source[],
  assets: readonly PackAsset[],
  check: (packDir: string, sdkDir: string, manifest: any) => Promise<void> | void,
): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-real-'));
  try {
    const wsDir = path.join(temp, 'ws');
    const wsPath = writeWorkspace(wsDir, sources, deps, assets);
    const build = spawnSync(process.execPath, [CLI, 'build', wsPath, '--json'], {
      encoding: 'utf8',
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(build.status, 0, build.stdout + build.stderr);
    const packDir = findPackDir(wsDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(packDir, 'assets.json'), 'utf8'));
    assert.deepEqual(
      manifest.assets.map((a: { id: string; kind: string }) => `${a.kind}:${a.id}`),
      assets.map((a) => `${a.kind}:${a.id}`),
    );
    await check(packDir, path.join(wsDir, 'dist/build/sdk'), manifest);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
