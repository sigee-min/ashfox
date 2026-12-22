// Shared harness for the runtime SDK real-product tests: a CLI build of showcase sources into a
// game pack and the generated Three.js SDK with the real GLTFLoader.
import { commandOutput, REPO_ROOT, withTempDir } from './observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createRequire } from 'node:module';
import ts from 'typescript';
import { materializeShowcaseSlice, type EntryKey } from './showcaseslice';

const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
// The ESM build is the instance GLTFLoader imports; the SDK must share it.
export const THREE = repoRequire(path.join(REPO_ROOT, 'node_modules/three/build/three.module.js'));
const { GLTFLoader } = repoRequire('three/examples/jsm/loaders/GLTFLoader.js');

type PackAsset = { kind: string; id: string; source: string; path: string };

const writeWorkspace = (wsPath: string, assets: readonly PackAsset[]): string => {
  const slice = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
  const config = {
    ...slice,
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
    sdk: ['three', 'bevy'],
  };
  fs.writeFileSync(wsPath, JSON.stringify(config));
  return wsPath;
};

export const findPackDir = (wsDir: string): string => {
  const root = path.join(wsDir, 'dist/game');
  const manifests = fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'manifest.json');
  assert.equal(manifests.length, 1);
  return path.dirname(path.join(root, manifests[0]!));
};

export const loadThreeSdk = (sdkDir: string) => {
  const sdkFile = path.join(sdkDir, 'ashfox-three.ts');
  const appFile = path.join(sdkDir, '__consumer.ts');
  const source = fs.readFileSync(sdkFile, 'utf8');
  const app =
    "import type * as T from 'three';\nimport { createAshfoxRuntime, openWorldDelivery } from './ashfox-three';\nexport const go = async (s: T.Scene, r: T.WebGLRenderer, u: string) => createAshfoxRuntime({ scene: s, renderer: r }).loadWorld(u, { delivery: await openWorldDelivery(u), transcoder: { jsUrl: '/a.js', wasmUrl: '/a.wasm' } });";
  fs.writeFileSync(appFile, app);
  const opts = JSON.parse(
    '{"noEmit":true,"strict":true,"target":9,"module":99,"moduleResolution":100,"skipLibCheck":true}',
  );
  try {
    assert.deepEqual(ts.getPreEmitDiagnostics(ts.createProgram([sdkFile, appFile], opts)), []);
  } finally {
    fs.rmSync(appFile, { force: true });
  }
  const js = ts
    .transpileModule(source, { compilerOptions: { target: 9, module: 1 } })
    .outputText.replace(/typeof import\.meta[^;]+/, '""');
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

const expectedPackAssetKeys = (
  packDir: string,
  manifest: {
    readonly assets: readonly {
      readonly id: string;
      readonly kind: string;
      readonly meta?: string;
    }[];
  },
  assets: readonly PackAsset[],
): string[] => {
  const byId = new Map<string, string>(assets.map((a) => [a.id, `${a.kind}:${a.id}`]));
  for (const entry of manifest.assets) {
    if (entry.kind !== 'world' || !entry.meta) continue;
    const world = JSON.parse(fs.readFileSync(path.join(packDir, entry.meta), 'utf8')) as {
      ambience?: {
        presets?: Record<string, { layers?: readonly { sound: string }[] }>;
        reverb?: Record<string, string>;
      };
    };
    for (const preset of Object.values(world.ambience?.presets ?? {})) {
      for (const layer of preset.layers ?? []) byId.set(layer.sound, `sound:${layer.sound}`);
    }
    for (const irId of Object.values(world.ambience?.reverb ?? {})) {
      byId.set(irId, `sound:${irId}`);
    }
  }
  return [...byId.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, value]) => value);
};

/** Builds the selected showcase entries and their source closure into one game pack. */
export const withRealPack = async (
  pack: {
    readonly assets: readonly PackAsset[];
  } & (
    | {
        readonly sources: readonly EntryKey[];
        readonly sourceOverrides?: Readonly<Record<string, string>>;
      }
    | { readonly materialize: (dir: string) => string }
  ),
  check: (packDir: string, sdkDir: string, manifest: any) => Promise<void> | void,
): Promise<void> =>
  withTempDir('ashfox-sdk-real-', async (temp) => {
    const { assets } = pack;
    const wsDir = path.join(temp, 'ws');
    const sourcePath =
      'materialize' in pack
        ? pack.materialize(wsDir)
        : materializeShowcaseSlice(wsDir, pack.sources, true, pack.sourceOverrides);
    const wsPath = writeWorkspace(sourcePath, assets);
    const build = await commandOutput(['build', wsPath, '--json'], { timeout: 300000 });
    assert.equal(build.status, 0, build.stdout + build.stderr);
    const packDir = findPackDir(wsDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(
      manifest.assets.map((a: { id: string; kind: string }) => `${a.kind}:${a.id}`),
      expectedPackAssetKeys(packDir, manifest, assets),
    );
    await check(packDir, path.join(wsDir, 'dist/build/sdk'), manifest);
  });
