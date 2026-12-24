import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRuntimeSdk } from '../../../src';
import { runBrowserModule } from '../chromeHarness';
import type { wetFixture } from './wetfixture';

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

export const nativeTools = () => ({
  cargo: requireOnCi(probeCargo(), 'pinned Rust/Cargo 1.97.1 toolchain'),
});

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
const checkThreeWaterCompile = async (): Promise<void> => {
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

export const worldDataFixture = (
  manifest: ReturnType<typeof wetFixture>['manifest'],
  life: Record<string, unknown>,
): Record<string, unknown> => ({
  ...manifest,
  seaLevel: 2,
  canopyFile: 'raw/world_canopy.glb',
  zones: [
    {
      name: 'zone"a',
      kind: 'wild',
      bounds: { minX: -10, minZ: -10, maxX: 10, maxZ: 10 },
      danger: 1,
      spawnPoints: [[2, 3, 4]],
    },
  ],
  worldState: {
    ...manifest.worldState,
    urbanStageLighting: true,
    ...JSON.parse(
      '{"nightLights":[{"id":"lamp\\"a","sourceKind":"building","fixture":"street_lamp","position":[1,2,3],"color":"#ffdd99","radius":8,"intensity":2,"shadow":true}],"interiorLights":[{"id":"hearth_1","fixture":"street_lamp","position":[2,1,2],"color":"#ffaa55","radius":6,"intensity":1.5,"flicker":0.2,"enclosure":{"min":[-4,0,-4],"max":[4,4,4]}}],"subterraneanLights":[{"id":"cave_1","fixture":"street_lamp","position":[3,-5,1],"color":"#88ccff","radius":7,"intensity":1.2}]}',
    ),
    life: {
      ...life,
      ...JSON.parse(
        '{"residents":[{"id":"res_1","settlement":"town","home":"hut_1","trade":"miner","model":"miner","carry":"dusk","speedMps":1.3,"loops":[{"stages":["noon","golden_hour"],"points":[[1,0,2],[5,0,2]],"stops":[{"at":0,"activity":"sit","facingDeg":90,"dwellS":4,"seat":[1,0.5,2]}]}]}],"animals":[{"id":"elk_1","settlement":"town","yard":"pasture_north","species":"elk","scale":1.5,"feed":"browse","speedMps":2.1,"loops":[{"stages":["noon"],"points":[[3,0,4],[6,0,4]],"stops":[]}]}],"flocks":[{"id":"flock_1","settlement":"town","model":"tern","center":[4,12,5],"radius":14,"count":6,"stages":["noon"]},{"id":"flock_2","model":"swift","center":[-2,10,1],"radius":8,"count":4,"stages":["noon"]}],"vehicles":[{"id":"veh_1","settlement":"town","kind":"utility","model":"wagon","color":3368601,"speedMps":3.5,"phase":0.25,"closed":false,"points":[[0,0,0],[10,0,0]],"holds":[{"at":1,"dwellS":2}],"stages":["noon"]}]}',
      ),
    },
  },
});

/**
 * #3437 real-export interoperability check on the native shard:
 * builds a temporary harbor game pack through the real CLI, emits both Three.js and Bevy SDKs,
 * compiles the emitted Bevy crate, and runs its headless example against the real pack.
 */
const checkBevyRealExport = (cargo: string | undefined): void => {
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
      .filter((rel) => path.basename(rel) === 'manifest.json');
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
    // The example stops at the first tiles it shows: all the roots of the index, at once.
    const index = fs
      .readdirSync(packDir, { recursive: true, encoding: 'utf8' })
      .find((rel) => path.basename(rel) === 'index.jsonl')!;
    const [head] = fs.readFileSync(path.join(packDir, index), 'utf8').split('\n');
    const { roots } = JSON.parse(head!) as { roots: readonly unknown[] };
    assert.match(out, new RegExp(`^Loaded ${roots.length} tiles$`, 'm'));
    assert.match(out, /Headless server completed cleanly/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

export const checkNativeWetBinding = async ({
  cargo,
}: ReturnType<typeof nativeTools>): Promise<void> => {
  await checkThreeWaterCompile();
  checkBevyRealExport(cargo);
};
