import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRuntimeSdk } from '../../../src';
import { runBrowserModule } from '../chromeHarness';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const HARBOR_FIXTURE_ROOT = path.join(
  REPO_ROOT,
  'apps/cli/tests/integration/support/fixtures/harbor',
);
const CLI_DIST = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const probeCargo = (): string | undefined => {
  const result = spawnSync('cargo', ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim();
};

const requireOnCi = (value: string | undefined, toolchain: string): string | undefined => {
  if (process.env.CI !== undefined || process.env.ASHFOX_REQUIRE_NATIVE === '1') {
    assert.ok(value, `CI native wire conformance requires ${toolchain}`);
  }
  return value;
};

const spawnChecked = (
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  const output = (result.stdout ?? '') + (result.stderr ?? '');
  assert.equal(result.status, 0, `${command} ${args.join(' ')}:\n${output}`);
  return output;
};

/** Compile and link the actual generated Three water program in a real WebGL2 context. */
export const checkThreeWaterCompile = async (): Promise<void> => {
  const sdk = generateRuntimeSdk('three').find((f) => f.fileName.endsWith('.ts'))!;
  const status = await runBrowserModule<string>(
    `${sdk.content}
export function run() {
  const renderer = new THREE.WebGLRenderer();
  renderer.setSize(32, 32);
  renderer.debug.checkShaderErrors = true;
  renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
    throw new Error(gl.getProgramInfoLog(program) + '\\n' + gl.getShaderInfoLog(vertex) + '\\n' + gl.getShaderInfoLog(fragment));
  };
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(0, 3, 4);
  camera.lookAt(0, 0, 0);
  const geometry = new THREE.PlaneGeometry(4, 4);
  geometry.rotateX(-Math.PI / 2);
  geometry.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array([1,0,0,0,1,1,0,0,1,0,0,0,1,1,0,0]), 4));
  const mesh = new THREE.Mesh(geometry);
  mesh.material = createAshfoxWaterMaterial(new Set([mesh]));
  scene.add(mesh);
  renderer.compile(scene, camera);
  renderer.render(scene, camera);
  mesh.material.dispose(); geometry.dispose(); renderer.dispose();
  return 'ASHFOX_WATER_SHADER_OK';
}`,
    undefined,
    REPO_ROOT,
  );
  assert.equal(status, 'ASHFOX_WATER_SHADER_OK');
};

/**
 * #3437 real-export interoperability check on the native shard:
 * builds a temporary harbor game pack through the real CLI, emits both Three.js and Bevy SDKs,
 * compiles the emitted Bevy crate, and runs its headless example against the real pack.
 */
export const checkBevyRealExport = async (): Promise<void> => {
  const cargo = requireOnCi(probeCargo(), 'pinned Rust/Cargo 1.97.1 toolchain');
  if (!cargo) return;
  const requireCli = process.env.CI !== undefined || process.env.ASHFOX_REQUIRE_NATIVE === '1';
  if (!fs.existsSync(CLI_DIST)) {
    if (requireCli) assert.fail(`Missing built CLI at ${CLI_DIST} for #3437 real-export check`);
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-bevy-interop-'));
  try {
    const wsDir = path.join(dir, 'ws');
    fs.cpSync(HARBOR_FIXTURE_ROOT, wsDir, { recursive: true });
    const wsPath = path.join(wsDir, '.ashfoxworkspace');
    const base = JSON.parse(fs.readFileSync(wsPath, 'utf8')) as {
      exports: { name: string; entry: { packageName: string } }[];
    };
    const packAssets = base.exports.map(({ name, entry }) => {
      const kind = entry.packageName.slice(0, -1);
      return { id: `${kind}.${name}`, source: name, path: `${entry.packageName}/${name}` };
    });
    fs.writeFileSync(
      wsPath,
      JSON.stringify({
        ...base,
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
            assets: packAssets,
          },
        ],
        sdk: ['three', 'bevy'],
      }),
    );
    spawnChecked(process.execPath, [CLI_DIST, 'build', wsPath, '--json'], wsDir);
    const packRoot = path.join(wsDir, 'dist/game');
    const manifests = fs
      .readdirSync(packRoot, { recursive: true, encoding: 'utf8' })
      .filter(
        (rel) =>
          path.basename(rel) === 'manifest.json' && !rel.split(path.sep).includes('generations'),
      );
    assert.equal(manifests.length, 1, 'CLI emitted exactly one game pack manifest.json');
    const packDir = path.dirname(path.join(packRoot, manifests[0]!));
    const sdkDir = path.join(wsDir, 'dist/build/sdk');
    assert.ok(fs.existsSync(path.join(sdkDir, 'ashfox-three.ts')), 'Three.js SDK emitted');
    assert.ok(fs.existsSync(path.join(sdkDir, 'bevy/Cargo.toml')), 'Bevy workspace emitted');
    assert.ok(fs.existsSync(path.join(sdkDir, 'bevy/src/hooks.rs')), 'Bevy hooks.rs emitted');
    assert.ok(!fs.existsSync(path.join(sdkDir, 'AshfoxRuntime.cs')), 'No Unity output');
    assert.ok(!fs.existsSync(path.join(sdkDir, 'ashfox_runtime.gd')), 'No Godot output');
    const targetDir = process.env.CARGO_TARGET_DIR || path.join(dir, 'target');
    const bevyManifest = path.join(sdkDir, 'bevy/Cargo.toml');
    const cargoEnv = {
      ...process.env,
      CARGO_TARGET_DIR: targetDir,
      ASHFOX_REAL_EXPORT_DIR: packDir,
    };
    spawnChecked(
      'cargo',
      ['check', '--manifest-path', bevyManifest, '--no-default-features', '--locked'],
      wsDir,
      cargoEnv,
    );
    const out = spawnChecked(
      'cargo',
      ['run', '--manifest-path', bevyManifest, '--example', 'headless', '--locked'],
      wsDir,
      cargoEnv,
    );
    assert.match(out, /^Ready for play with [1-9]\d* tiles$/m);
    assert.match(out, /Headless server completed cleanly/);
    const spatial = path.join(sdkDir, 'spatial/Cargo.toml');
    const current = path.join(packDir, 'worlds/beacon_cove/current.json');
    const read = () =>
      spawnChecked(
        'cargo',
        ['run', '--locked', '--manifest-path', spatial, '--example', 'regional', '--', current],
        wsDir,
        cargoEnv,
      );
    const opened = read();
    assert.match(opened, /beacon_cove: [1-9]\d+ placements/);
    assert.match(opened, /Ground at origin: Some/);
    const { openVoxelWorld } = await import(
      pathToFileURL(path.join(sdkDir, 'ashfox-simulation.mjs')).href
    );
    const wasm = fs.readFileSync(path.join(sdkDir, 'ashfox-voxel.wasm'));
    const web = await openVoxelWorld('current.json', 'beacon_cove', wasm, {
      fetchFn: async (url: string) =>
        new Response(fs.readFileSync(path.join(path.dirname(current), url))),
    });
    try {
      const pins = web.pinSet();
      const regions = [
        [-1, 0],
        [0, 0],
        [0, -1],
        [-1, -1],
      ] as [number, number][];
      const hit = (x: number, z: number) =>
        web.runtime.trace([x, 64, z], undefined, [0, -96, 0], 0xffffffff);
      for (const order of [regions, [...regions].reverse()]) {
        assert.equal(await pins.keep_loaded(order), 'ready');
        assert.equal(hit(0, 0), Number(/material: (\d+)/.exec(opened)?.[1]));
        // Equal ground across two leaf palettes, then a different surface.
        assert.ok(hit(-32, 1));
        assert.equal(hit(-32, 1), hit(-1, -32));
        assert.notEqual(hit(-32, 1), hit(-32, -16));
      }
    } finally {
      web.dispose();
    }
    const root = JSON.parse(fs.readFileSync(current, 'utf8'));
    const [page, ...rest] = root.pages;
    for (const [change, error] of [
      [{ pages: rest }, /Error: Invalid/],
      [{ pages: [{ ...page, sha256: rest[0].sha256 }, ...rest] }, /Error: Stale/],
      [{ generation: '0'.repeat(root.generation.length) }, /Error: Unavailable/],
    ] as const) {
      fs.writeFileSync(current, JSON.stringify({ ...root, ...change }));
      assert.throws(read, error);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
