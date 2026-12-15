import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
import { GAME_WIRE_LIMITS } from '../../../../../packages/library/sdk/spec/gameManifest';
import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import { encodeGlbContainer } from '../../../src/export/targets/gltf/mesh/glb';
import { testCamera } from '../worldatmo';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { generateRuntimeSdk } from '../../../src';
import { ALL_STD_PRESETS } from '../worldparticles';
import { unityPointProbe } from './unitypoints';
import { wetFixture } from './wetfixture';
import type { ManifestCase } from '../gamecases';

const PREFIX = 'ASHFOX_WIRE_RESULT:';

const probe = (command: string, args: string[]): string | null => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10000 });
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result.stdout.trim();
};

const run = (
  command: string,
  args: string[],
  cwd: string,
  cases: readonly ManifestCase[],
): void => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}\n${result.stdout}`);
  const output = result.stdout.split('\n').find((line) => line.startsWith(PREFIX));
  assert.ok(
    output,
    `${command} returned no conformance results: ${result.stderr}\n${result.stdout}`,
  );
  const errors: unknown = JSON.parse(output.slice(PREFIX.length));
  assert.ok(Array.isArray(errors));
  assert.equal(errors.length, cases.length);
  cases.forEach(({ label, diagnostic }, i) => {
    const error: unknown = errors[i];
    if (diagnostic) {
      assert.equal(typeof error, 'string', `${command}: ${label}`);
      assert.match(String(error), diagnostic, `${command}: ${label}`);
    } else assert.ok(error === null || error === '', `${command}: ${label}: ${String(error)}`);
  });
};

const requireOnCi = (value: string | undefined, toolchain: string): string | undefined => {
  if (process.env.CI !== undefined)
    assert.ok(value, `CI native wire conformance requires ${toolchain}`);
  return value;
};

const godotCommand = (): string | undefined =>
  ['godot4', 'godot'].find((bin) => probe(bin, ['--version'])?.startsWith('4.'));

const dotnetFramework = (): string | undefined => {
  const sdks = probe('dotnet', ['--list-sdks']);
  const majors = (sdks ?? '')
    .split('\n')
    .map((line) => Number(/^\d+/.exec(line)?.[0]))
    .filter((n) => n >= 6);
  return majors.length ? `net${Math.max(...majors)}.0` : undefined;
};

export const nativeTools = () => ({
  command: requireOnCi(godotCommand(), 'Godot 4'),
  framework: requireOnCi(dotnetFramework(), '.NET SDK 6 or newer'),
});

const godot = (
  root: string,
  command: string,
  source: string,
  cases: readonly ManifestCase[],
  gameCount: number,
): void => {
  const script = `extends SceneTree\n${source}\n\nfunc _initialize():\n\tvar cases = JSON.parse_string(FileAccess.get_file_as_string("res://corpus.json"))\n\tvar results := []\n\tfor i in range(cases.size()):\n\t\tvar wire = JSON.parse_string(cases[i])\n\t\tif i == cases.size() - 1:\n\t\t\tresults.append(MutantGameWire.manifest_error(wire))\n\t\telse:\n\t\t\tresults.append(AshfoxGameWire.manifest_error(wire) if i < ${gameCount} else AshfoxWorldWire.manifest_error(wire))\n\tprint("${PREFIX}" + JSON.stringify(results))\n\tquit()\n`;
  fs.writeFileSync(
    path.join(root, 'project.godot'),
    'config_version=5\n[application]\nconfig/name="Ashfox wire test"\n',
  );
  fs.writeFileSync(path.join(root, 'wire.gd'), script);
  run(command, ['--headless', '--path', root, '--script', 'wire.gd'], root, cases);
};

const unity = (
  root: string,
  framework: string,
  source: string,
  cases: readonly ManifestCase[],
  gameCount: number,
): void => {
  // The emitted wire reader has no UnityEngine dependency: compile and run its actual C# on .NET.
  fs.writeFileSync(
    path.join(root, 'NuGet.Config'),
    '<configuration><packageSources><clear /></packageSources></configuration>',
  );
  fs.writeFileSync(
    path.join(root, 'Wire.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
  );
  fs.writeFileSync(
    path.join(root, 'Wire.cs'),
    `using System;\nusing System.Collections.Generic;\nusing System.Globalization;\nusing System.Text;\nnamespace Ashfox.Runtime {\n${source}\n}\n`,
  );
  fs.writeFileSync(
    path.join(root, 'Program.cs'),
    `using System;\nusing System.IO;\nusing System.Text.Json;\nusing System.Linq;\nusing Ashfox.Runtime;\nvar corpus = JsonSerializer.Deserialize<string[]>(File.ReadAllText("corpus.json"));\nConsole.WriteLine("${PREFIX}" + JsonSerializer.Serialize(corpus.Select((wire, i) => i == corpus.Length - 1 ? Ashfox.Runtime.Mutant.AshfoxGameWire.ManifestError(wire) : i < ${gameCount} ? AshfoxGameWire.ManifestError(wire) : AshfoxWorldWire.ManifestError(wire))));\n`,
  );
  run('dotnet', ['run', '--project', 'Wire.csproj'], root, cases);
};

/** Both native readers are required on CI; local runs use the installed toolchains. */
export const checkNativeWire = (
  { command, framework }: ReturnType<typeof nativeTools>,
  gd: string,
  cs: string,
  game: readonly ManifestCase[],
  world: readonly ManifestCase[],
  { gdMutant, csMutant, unsafe }: { gdMutant: string; csMutant: string; unsafe: ManifestCase },
): void => {
  if (!command && !framework) return;
  // Run both readers in one process. Only the mutant must accept the unsafe dimension.
  const cases = [...game, ...world, { label: 'mutant accepts ' + unsafe.label, json: unsafe.json }];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wire-'));
  try {
    fs.writeFileSync(path.join(root, 'corpus.json'), JSON.stringify(cases.map((c) => c.json)));
    if (command) {
      const mutant = gdMutant.replace(/\bAshfox(?=\w+Wire\b)/g, 'Mutant');
      godot(root, command, gd + '\n' + mutant, cases, game.length);
    }
    if (framework)
      unity(root, framework, cs + '\nnamespace Mutant {\n' + csMutant + '\n}', cases, game.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const nativeFixtureCommand = (
  command: string,
  args: string[],
  cwd: string,
  marker?: string,
): void => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, `${command}: ${output}`);
  const failures = output
    .split('\n')
    .filter((line) =>
      /SCRIPT ERROR|SHADER ERROR|Shader compilation failed|Failed to load script|ERROR:|at:.*gd:/.test(
        line,
      ),
    );
  assert.deepEqual(failures, [], failures.join('\n'));
  if (marker) assert.ok(output.includes(marker), output);
};

/** Compile and link the actual generated Three water program in a real WebGL context. */
const checkThreeWaterCompile = (dir: string): void => {
  const command =
    process.env.ASHFOX_CHROME_PATH ||
    (process.platform === 'darwin' &&
    fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : undefined);
  if (!requireOnCi(command, 'Chrome WebGL')) return;
  const sdk = generateRuntimeSdk('three').find((f) => f.fileName.endsWith('.ts'))!;
  const shaderCheck = `
    const marker = document.getElementById('result');
    try {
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
      geometry.setAttribute(
        '_sky_edge',
        new THREE.BufferAttribute(
          new Float32Array([1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0]),
          4,
        ),
      );
      const mesh = new THREE.Mesh(geometry);
      mesh.material = createAshfoxWaterMaterial(new Set([mesh]));
      scene.add(mesh);
      renderer.compile(scene, camera);
      renderer.render(scene, camera);
      ${unityPointProbe()}
      marker.textContent = 'ASHFOX_WATER_SHADER_OK';
      mesh.material.dispose(); geometry.dispose(); renderer.dispose();
    } catch (error) { marker.textContent = String(error); }
  `;
  const script = buildSync({
    stdin: {
      contents: sdk.content + '\n' + shaderCheck,
      loader: 'ts',
      resolveDir: path.resolve(__dirname, '../../../../..'),
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  }).outputFiles[0]!.text;
  fs.writeFileSync(path.join(dir, 'shader.js'), script);
  fs.writeFileSync(
    path.join(dir, 'shader.html'),
    '<!doctype html><body><pre id="result">pending</pre><script src="shader.js"></script></body>',
  );
  const result = spawnSync(
    command!,
    [
      '--headless',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--dump-dom',
      '--user-data-dir=' + path.join(dir, 'chrome'),
      'file://' + path.join(dir, 'shader.html'),
    ],
    { cwd: dir, encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ASHFOX_WATER_SHADER_OK/, result.stdout + result.stderr);
};

function audioFixture() {
  const emitter = {
    preset: 'river_flow',
    gainScale: 1,
    stageMask: 15,
    enclosure: -1,
    seed: 'flow',
  };
  const layer = {
    sound: 'sound',
    gain: 1,
    innerRadius: 1,
    outerRadius: 20,
    stageMask: 15,
    rainCoupling: 0,
    windCoupling: 0,
  };
  return {
    emitters: [
      { ...emitter, shape: 'box', min: [2, -1, -1], max: [3, 1, 1] },
      {
        ...emitter,
        shape: 'polyline',
        points: [
          [4, 0, -4],
          [4, 0, 4],
        ],
      },
    ],
    enclosures: [
      {
        id: 'room',
        min: [-1, -1, -1],
        max: [1, 1, 1],
        space: 'stone_hall',
        openness: 0,
        adjacent: [],
      },
    ],
    presets: { river_flow: { layers: [layer] } },
    beds: [],
  };
}

function writeView(dir: string) {
  const spawn = testCamera(0, { preset: 'street_level' });
  const { camera } = testCamera(0, { preset: 'portrait_subject', fov: 32, exposure_mode: 'auto' });
  const ambience = audioFixture();
  fs.writeFileSync(
    path.join(dir, 'view.json'),
    JSON.stringify({ spawn, ambience, fov: camera.fov }),
  );
  const doc = {
    asset: { version: '2.0' },
    extras: { ashfox: { camera } },
    scene: 0,
    scenes: [{ nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [],
    buffers: [],
    bufferViews: [],
    accessors: [],
  };
  fs.writeFileSync(path.join(dir, 'camera.glb'), encodeGlbContainer(doc, new Uint8Array()));
  fs.copyFileSync(
    path.join(__dirname, '../../../../library/sdk/spec/ambience.vectors.json'),
    path.join(dir, 'ambience.json'),
  );
}

function writeLifeFixture(dir: string, { manifest, glb }: ReturnType<typeof wetFixture>) {
  const life = {
    residentModels: ['miner'],
    residents: [{ model: 'miner', carry: 'dusk', speedMps: 1.3 }],
    animals: [{ species: 'elk', scale: 1.5, feed: 'browse' }],
    vehicles: [{ kind: 'utility', model: 'wagon' }],
    flocks: [{ model: 'tern' }, { model: 'swift' }, { model: 'tern' }],
    ambientEmitters: [],
  };
  const read = (value: unknown) =>
    readWorldManifest({ ...manifest, worldState: { ...manifest.worldState, life: value } });
  read(life);
  assert.throws(() =>
    read({ archetypes: ['miner'], residents: [{ archetype: 'miner' }], ambientEmitters: [] }),
  );
  assert.throws(() => read({ ...life, vehicles: [{ kind: 'utility' }] }));
  assert.throws(() => read({ ...life, animals: [{ species: 'elk' }] }));
  fs.writeFileSync(path.join(dir, 'population.json'), JSON.stringify(life));
  fs.mkdirSync(path.join(dir, 'npcs'));
  // Sidecars are read as bytes by the SDK, outside Godot's scene importer.
  fs.writeFileSync(path.join(dir, 'npcs/.gdignore'), '');
  for (const { id, clips } of worldModelBindings(life)) {
    const base = path.join(dir, 'npcs', id);
    fs.writeFileSync(base + '.glb', glb);
    if (!clips.length) continue;
    const meta = {
      schemaVersion: GAME_WIRE_LIMITS.crowdBatVersion,
      width: 3,
      height: clips.length,
      boneCount: 1,
      fps: 15,
      clips: Object.fromEntries(
        clips.map((name, i) => [
          name,
          { id: i, startRow: i, frameCount: 1, durationSeconds: 1 / 15, loop: 'loop' },
        ]),
      ),
    };
    fs.writeFileSync(base + '.bat.json', JSON.stringify(meta));
    fs.writeFileSync(base + '.bat.bin', Buffer.alloc(meta.width * meta.height * 8));
  }
}

/** Executed adapter path in the existing gamewire CI unit. */
export const checkNativeWetBinding = ({
  command: godot,
  framework,
}: ReturnType<typeof nativeTools>): void => {
  const fixture = wetFixture();
  const fixtureDir = path.join(__dirname, '../../export/fixtures/gamewire');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wet-'));
  try {
    writeLifeFixture(dir, fixture);
    checkThreeWaterCompile(dir);
    if (godot) {
      for (const file of generateRuntimeSdk('godot'))
        fs.writeFileSync(path.join(dir, file.fileName), file.content);
      fs.writeFileSync(
        path.join(dir, 'project.godot'),
        'config_version=5\n[application]\nconfig/name="Ashfox wet binding"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      );
      for (const script of ['wet.gd', 'lighting.gd'])
        fs.copyFileSync(path.join(fixtureDir, script), path.join(dir, script));
      fs.writeFileSync(
        path.join(dir, 'wet.json'),
        JSON.stringify({
          manifest: fixture.manifest,
          look: fixture.look,
          golden: fixture.golden,
          scatterGolden: fixture.scatterGolden,
        }),
      );
      fs.writeFileSync(path.join(dir, 'mixed.bin'), fixture.glb);
      nativeFixtureCommand(
        godot,
        ['--headless', '--editor', '--path', dir, '--import', '--quit'],
        dir,
      );
      nativeFixtureCommand(
        godot,
        ['--headless', '--path', dir, '--script', 'wet.gd', '--quit-after', '200'],
        dir,
        'ASHFOX_NATIVE_WET_OK',
      );
    }
    if (framework) {
      writeView(dir);
      // Compile the complete generated SDK (actual core + v6 adapter), not extracted snippets.
      for (const file of generateRuntimeSdk('unity'))
        if (file.fileName.endsWith('.cs') || file.fileName.endsWith('.shader'))
          fs.writeFileSync(path.join(dir, file.fileName), file.content);
      for (const name of [
        'UnityStubs.cs',
        'Points.cs',
        'RenderGraph.cs',
        'Ambient.cs',
        'CameraAudio.cs',
      ])
        fs.copyFileSync(path.join(fixtureDir, name), path.join(dir, name));
      fs.writeFileSync(
        path.join(dir, 'Wet.csproj'),
        `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
      );
      fs.writeFileSync(
        path.join(dir, 'NuGet.Config'),
        '<configuration><packageSources><clear /></packageSources></configuration>',
      );
      fs.copyFileSync(
        path.join(__dirname, '../../../../library/sdk/spec/pointShadowVectors.json'),
        path.join(dir, 'points.json'),
      );
      fs.writeFileSync(
        path.join(dir, 'ambient.json'),
        JSON.stringify({
          residentModels: [],
          ambientPresets: ALL_STD_PRESETS,
          ambientEmitters: Array.from({ length: 320 }, (_, i) => ({
            shape: 'point',
            preset: i % 2 ? 'firefly' : 'ember',
            position: [i % 2 ? 1 : -1, 0, 0],
            stageMask: 15,
            rateScale: 10000,
            seed: String(i),
          })),
        }),
      );
      fs.copyFileSync(path.join(fixtureDir, 'Wet.cs'), path.join(dir, 'Program.cs'));
      fs.writeFileSync(path.join(dir, 'mixed.bin'), fixture.glb);
      fs.writeFileSync(
        path.join(dir, 'wet.json'),
        JSON.stringify({
          manifest: fixture.manifest,
          look: fixture.look,
          golden: fixture.golden,
          parts: fixture.parts,
          scatterGolden: fixture.scatterGolden,
        }),
      );
      nativeFixtureCommand(
        'dotnet',
        ['run', '--project', 'Wet.csproj'],
        dir,
        'ASHFOX_NATIVE_WET_OK',
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
