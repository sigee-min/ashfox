import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
import { GAME_WIRE_LIMITS } from '../../../../../packages/library/sdk/spec/gameManifest';
import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import { encodeGlbContainer } from '../../../src/export/targets/gltf/mesh/glb';
import { testCamera } from '../worldatmo';
import { ambienceFixture } from '../worldcases';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { generateRuntimeSdk } from '../../../src';
import { ALL_STD_PRESETS } from '../worldparticles';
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
  if (process.env.CI !== undefined || process.env.ASHFOX_REQUIRE_NATIVE === '1')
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

export interface SoundDurationVectors {
  readonly acceptedJson: string;
  readonly expectedJson: string;
  readonly rejectedJsons: readonly string[];
}

/**
 * Preserves the exact IEEE-754 `0.5 / soundSampleRate` half-frame boundary across Godot's
 * `built_in_strtod`, which caps mantissa parsing at 18 digits including leading zeros
 * (truncating `0.000010416666666666666` below `0.5 / 48000`). Fixed-point producer vectors
 * (`1 / 48000`, `2399 / 48000`) stay untouched so Godot still exercises normalizing lossy
 * parsed decimals back to `float(frames) / rate`.
 */
export const godotSoundVectors = (sound: SoundDurationVectors): SoundDurationVectors => {
  const halfFrame = 0.5 / GAME_WIRE_LIMITS.soundSampleRate;
  return {
    ...sound,
    acceptedJson: sound.acceptedJson.replaceAll(
      JSON.stringify(halfFrame),
      halfFrame.toExponential(),
    ),
  };
};

const godot = (
  root: string,
  command: string,
  source: string,
  cases: readonly ManifestCase[],
  gameCount: number,
  sound: SoundDurationVectors,
): void => {
  const script = `extends SceneTree
${source}

func _initialize():
\tvar cases = JSON.parse_string(FileAccess.get_file_as_string("res://corpus.json"))
\tvar results := []
\tfor i in range(cases.size()):
\t\tvar wire = JSON.parse_string(cases[i])
\t\tif i == cases.size() - 1:
\t\t\tresults.append(MutantGameWire.manifest_error(wire))
\t\telse:
\t\t\tresults.append(AshfoxGameWire.manifest_error(wire) if i < ${gameCount} else AshfoxWorldWire.manifest_error(wire))
\tvar sound = JSON.parse_string(FileAccess.get_file_as_string("res://sound.json"))
\tvar acc = JSON.parse_string(sound.acceptedJson)
\tvar exp = JSON.parse_string(sound.expectedJson)
\tvar rate := float(AshfoxGameWire.GAME_LIMITS["soundSampleRate"])
\tfor asset in exp["assets"]:
\t\tif asset.get("kind") == "sound":
\t\t\tfor v in asset["variants"]:
\t\t\t\tv["durationSeconds"] = float(v["frames"]) / rate
\tvar acc_err := AshfoxGameWire.manifest_error(acc)
\tif acc_err != "":
\t\tpush_error("Godot sound duration rejected: " + acc_err)
\t\tquit(1)
\t\treturn
\tif acc != exp:
\t\tpush_error("Godot sound duration normalization mismatch")
\t\tquit(1)
\t\treturn
\tfor bad_json in sound.rejectedJsons:
\t\tvar bad = JSON.parse_string(bad_json)
\t\tvar orig = bad.duplicate(true)
\t\tvar err := AshfoxGameWire.manifest_error(bad)
\t\tif not err.ends_with("durationSeconds must equal frames / 48000") or bad != orig:
\t\t\tpush_error("Godot rejected sound duration mutated or accepted: " + err)
\t\t\tquit(1)
\t\t\treturn
\tprint("${PREFIX}" + JSON.stringify(results))
\tquit()
`;
  fs.writeFileSync(path.join(root, 'sound.json'), JSON.stringify(godotSoundVectors(sound)));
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
  sound: SoundDurationVectors,
): void => {
  // The emitted wire reader has no UnityEngine dependency: compile and run its actual C# on .NET.
  fs.writeFileSync(path.join(root, 'sound.json'), JSON.stringify(sound));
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
    `using System;\nusing System.IO;\nusing System.Text.Json;\nusing System.Linq;\nusing Ashfox.Runtime;\nvar corpus = JsonSerializer.Deserialize<string[]>(File.ReadAllText("corpus.json"));\nusing var sound = JsonDocument.Parse(File.ReadAllText("sound.json"));\nvar accJson = sound.RootElement.GetProperty("acceptedJson").GetString();\nif (AshfoxGameWire.ManifestError(accJson) != null) throw new Exception("accepted sound duration rejected");\nusing var exp = JsonDocument.Parse(sound.RootElement.GetProperty("expectedJson").GetString());\nforeach (var v in exp.RootElement.GetProperty("assets")[0].GetProperty("variants").EnumerateArray())\n  if (AshfoxGameWire.SoundDurationSeconds(v.GetProperty("frames").GetDouble()) != v.GetProperty("durationSeconds").GetDouble()) throw new Exception("frame-derived duration mismatch");\nforeach (var bad in sound.RootElement.GetProperty("rejectedJsons").EnumerateArray()) {\n  var err = AshfoxGameWire.ManifestError(bad.GetString());\n  if (err == null || !err.EndsWith("durationSeconds must equal frames / 48000")) throw new Exception("expected duration error: " + err);\n}\nConsole.WriteLine("${PREFIX}" + JsonSerializer.Serialize(corpus.Select((wire, i) => i == corpus.Length - 1 ? Ashfox.Runtime.Mutant.AshfoxGameWire.ManifestError(wire) : i < ${gameCount} ? AshfoxGameWire.ManifestError(wire) : AshfoxWorldWire.ManifestError(wire))));\n`,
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
  extra: {
    gdMutant: string;
    csMutant: string;
    unsafe: ManifestCase;
    sound: SoundDurationVectors;
  },
): void => {
  if (!command && !framework) return;
  const { gdMutant, csMutant, unsafe, sound } = extra;
  // Run both readers in one process. Only the mutant must accept the unsafe dimension.
  const cases = [...game, ...world, { label: 'mutant accepts ' + unsafe.label, json: unsafe.json }];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wire-'));
  try {
    fs.writeFileSync(path.join(root, 'corpus.json'), JSON.stringify(cases.map((c) => c.json)));
    if (command) {
      const mutant = gdMutant.replace(/\bAshfox(?=\w+Wire\b)/g, 'Mutant');
      godot(root, command, gd + '\n' + mutant, cases, game.length, sound);
    }
    if (framework)
      unity(
        root,
        framework,
        cs + '\nnamespace Mutant {\n' + csMutant + '\n}',
        cases,
        game.length,
        sound,
      );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

export const nativeFixtureCommand = (
  command: string,
  args: string[],
  cwd: string,
  marker?: string,
  expectedErrors: readonly RegExp[] = [],
): string => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, `${command}: ${output}`);
  const lines = output.split('\n');
  const isFailure = (line: string): boolean =>
    /SCRIPT ERROR|SHADER ERROR|Shader compilation failed|Failed to load script|ERROR:|at:.*gd:/.test(
      line,
    );
  const matchedExpected = new Set<number>();
  const unexpected: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!isFailure(line)) continue;
    const hit = expectedErrors.findIndex((re) => re.test(line));
    if (hit >= 0) {
      matchedExpected.add(hit);
      continue;
    }
    if (/^\s+at:.*gd:/.test(line) && i > 0 && expectedErrors.some((re) => re.test(lines[i - 1]!)))
      continue;
    unexpected.push(line);
  }
  for (let i = 0; i < expectedErrors.length; i++)
    assert.ok(
      matchedExpected.has(i),
      `${command}: missing expected diagnostic ${expectedErrors[i]}\n${output}`,
    );
  assert.deepEqual(unexpected, [], unexpected.join('\n'));
  if (marker) assert.ok(output.includes(marker), output);
  return output;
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

function cameraCases() {
  const { camera } = testCamera(0, { focus: 'distance', aperture: 2 });
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  const valid: object[] = [];
  for (const aperture of [2 ** -64, 2, max])
    for (const distance of [2 ** -149, 4, max / 2, max])
      valid.push({ ...camera, distance, aperture });
  for (const maxCocPx of [0, 2 ** -115]) valid.push({ ...camera, maxCocPx });
  const invalid: { field: string; record: object }[] = [
    { field: 'late', record: { ...camera, late: true } },
    {
      field: 'first',
      record: {
        first: true,
        ...Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['extra' + i, i])),
      },
    },
    {
      field: 'targetEv',
      record: {
        ...camera,
        exposure: {
          ...camera.exposure,
          targetEv: camera.exposure.targetEv + 1e-13,
        },
      },
    },
  ];
  for (const [field, values] of Object.entries({
    aperture: [2 ** -150, 1e-38, 2 ** -65, max * (1 + Number.EPSILON), 1e40],
    distance: [2 ** -150, max * (1 + Number.EPSILON), 1e40],
    maxCocPx: [1e-50, 2 ** -149, 2 ** -116],
  })) {
    for (const value of values) invalid.push({ field, record: { ...camera, [field]: value } });
  }
  return { valid, invalid };
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const RAW_GLB_PREFIX = 'ASHFOX_RAW_GLB_SHA256:';

function writeSharedFixtures(dir: string, fixture: ReturnType<typeof wetFixture>) {
  const life = {
    residentModels: ['miner'],
    residents: [{ model: 'miner', carry: 'dusk', speedMps: 1.3 }],
    animals: [{ species: 'elk', scale: 1.5, feed: 'browse' }],
    vehicles: [{ kind: 'utility', model: 'wagon' }],
    flocks: [{ model: 'tern' }, { model: 'swift' }, { model: 'tern' }],
    ambientEmitters: [],
  };
  const read = (value: unknown) =>
    readWorldManifest({
      ...fixture.manifest,
      worldState: { ...fixture.manifest.worldState, life: value },
    });
  read(life);
  assert.throws(() =>
    read({
      archetypes: ['miner'],
      residents: [{ archetype: 'miner' }],
      ambientEmitters: [],
    }),
  );
  assert.throws(() => read({ ...life, vehicles: [{ kind: 'utility' }] }));
  assert.throws(() => read({ ...life, animals: [{ species: 'elk' }] }));
  fs.writeFileSync(path.join(dir, 'population.json'), JSON.stringify(life));
  fs.mkdirSync(path.join(dir, 'npcs'));
  // Sidecars are read as bytes by the SDK, outside Godot's scene importer.
  fs.writeFileSync(path.join(dir, 'npcs/.gdignore'), '');
  for (const { id, clips } of worldModelBindings(life)) {
    const base = path.join(dir, 'npcs', id);
    fs.writeFileSync(base + '.glb', fixture.glb);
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
          {
            id: i,
            startRow: i,
            frameCount: 1,
            durationSeconds: 1 / 15,
            loop: 'loop',
          },
        ]),
      ),
    };
    fs.writeFileSync(base + '.bat.json', JSON.stringify(meta));
    fs.writeFileSync(base + '.bat.bin', Buffer.alloc(meta.width * meta.height * 8));
  }
  const spawn = testCamera(0, { preset: 'street_level' });
  const { camera } = testCamera(0, {
    preset: 'portrait_subject',
    fov: 32,
    exposure_mode: 'auto',
  });
  fs.writeFileSync(
    path.join(dir, 'view.json'),
    JSON.stringify({ spawn, ambience: audioFixture(), fov: camera.fov }),
  );
  const cameraDoc = {
    asset: { version: '2.0' },
    extras: { ashfox: { camera, look: fixture.look } },
    scene: 0,
    scenes: [{ nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [],
    buffers: [],
    bufferViews: [],
    accessors: [],
  };
  const cameraBytes = encodeGlbContainer(cameraDoc, new Uint8Array());
  // Wire-only scope: raw GLB byte fixtures live under a fixture-only .gdignore directory
  // (matching npcs/.gdignore) so both Godot FileAccess and .NET File.ReadAllBytes read the
  // unchanged compiled bytes while keeping Godot editor import enabled for scripts/shaders.
  // Canonical Godot GLB scene/mesh import (KHR_mesh_quantization + EXT_meshopt_compression)
  // is tracked separately in #2609.
  const rawDir = path.join(dir, 'raw');
  fs.mkdirSync(rawDir);
  fs.writeFileSync(path.join(rawDir, '.gdignore'), '');
  fs.writeFileSync(path.join(rawDir, 'camera.glb'), cameraBytes);
  fs.writeFileSync(path.join(rawDir, 'chunk.glb'), fixture.glb);
  assert.ok(
    fs.readdirSync(dir).every((name) => !name.endsWith('.glb')),
    'raw GLB fixtures must live under a .gdignore directory, not at the project root',
  );
  const rawGlb = {
    chunkPath: 'raw/chunk.glb',
    chunkBytes: fixture.glb.byteLength,
    chunkSha256: sha256Hex(fixture.glb),
    cameraPath: 'raw/camera.glb',
    cameraBytes: cameraBytes.byteLength,
    cameraSha256: sha256Hex(cameraBytes),
  };
  fs.copyFileSync(
    path.join(__dirname, '../../../../library/sdk/spec/ambience.vectors.json'),
    path.join(dir, 'ambience.json'),
  );
  fs.copyFileSync(
    path.join(__dirname, '../../../../library/sdk/spec/pointShadowVectors.json'),
    path.join(dir, 'points.json'),
  );
  fs.writeFileSync(
    path.join(dir, 'wet.json'),
    JSON.stringify({
      manifest: fixture.manifest,
      look: fixture.look,
      golden: fixture.golden,
      scatterGolden: fixture.scatterGolden,
      meshopt: fixture.meshopt,
      rawGlb,
      presets: ALL_STD_PRESETS,
      cameraCases: cameraCases(),
      ambienceFixture,
    }),
  );
  return rawGlb;
}

const extractRawGlbDigest = (output: string, label: string): string => {
  const line = output
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(RAW_GLB_PREFIX));
  assert.ok(line, `${label}: missing ${RAW_GLB_PREFIX} line\n${output}`);
  return line.slice(RAW_GLB_PREFIX.length);
};

/**
 * Executed native wire-conformance path in the existing gamewire CI unit.
 * Proves wire parsing, sidecar/wet UV binding, and byte-identical GLB inputs across
 * Godot and .NET. Does not prove Godot scene/mesh import of quantized Meshopt GLBs (#2609).
 */
export const checkNativeWetBinding = ({
  command: godot,
  framework,
}: ReturnType<typeof nativeTools>): void => {
  const fixture = wetFixture();
  const fixtureDir = path.join(__dirname, '../../export/fixtures/gamewire');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wet-'));
  try {
    const rawGlb = writeSharedFixtures(dir, fixture);
    const expectedDigest = `${rawGlb.chunkSha256}:${rawGlb.cameraSha256}`;
    checkThreeWaterCompile(dir);
    let godotDigest: string | undefined;
    let dotnetDigest: string | undefined;
    if (godot) {
      for (const file of generateRuntimeSdk('godot'))
        fs.writeFileSync(path.join(dir, file.fileName), file.content);
      fs.writeFileSync(
        path.join(dir, 'project.godot'),
        'config_version=5\n[application]\nconfig/name="Ashfox wet binding"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      );
      for (const script of ['wet.gd', 'lighting.gd', 'conformance.gd'])
        fs.copyFileSync(path.join(fixtureDir, script), path.join(dir, script));
      fs.writeFileSync(
        path.join(dir, 'bat_reject.gd'),
        `extends SceneTree
func _initialize() -> void:
\tvar ok := AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 2)
\tok = ok and not AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 1)
\tok = ok and not AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 99)
\tif ok:
\t\tprint("ASHFOX_NATIVE_BAT_REJECT_OK")
\tquit(0 if ok else 1)
`,
      );
      nativeFixtureCommand(
        godot,
        ['--headless', '--editor', '--path', dir, '--import', '--quit'],
        dir,
      );
      const godotOutput = nativeFixtureCommand(
        godot,
        ['--headless', '--path', dir, '--script', 'wet.gd', '--quit-after', '200'],
        dir,
        'ASHFOX_NATIVE_WET_OK',
      );
      godotDigest = extractRawGlbDigest(godotOutput, 'godot');
      assert.equal(godotDigest, expectedDigest, 'Godot raw GLB digest mismatch');
      nativeFixtureCommand(
        godot,
        ['--headless', '--path', dir, '--script', 'bat_reject.gd', '--quit-after', '200'],
        dir,
        'ASHFOX_NATIVE_BAT_REJECT_OK',
        [
          /(?:USER )?ERROR: BAT sidecar a\.bat\.json received schema version 1, supported version 2\. Re-export the model\./,
          /(?:USER )?ERROR: BAT sidecar a\.bat\.json received schema version 99, supported version 2\. Re-export the model\./,
        ],
      );
    }
    if (framework) {
      // Compile the complete generated Unity SDK against minimal compile declarations and run shipped pure C#.
      for (const file of generateRuntimeSdk('unity'))
        if (file.fileName.endsWith('.cs'))
          fs.writeFileSync(path.join(dir, file.fileName), file.content);
      fs.copyFileSync(path.join(fixtureDir, 'UnityStubs.cs'), path.join(dir, 'UnityStubs.cs'));
      fs.copyFileSync(path.join(fixtureDir, 'Conformance.cs'), path.join(dir, 'Program.cs'));
      fs.writeFileSync(
        path.join(dir, 'Conformance.csproj'),
        `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
      );
      fs.writeFileSync(
        path.join(dir, 'NuGet.Config'),
        '<configuration><packageSources><clear /></packageSources></configuration>',
      );
      const dotnetOutput = nativeFixtureCommand(
        'dotnet',
        ['run', '--project', 'Conformance.csproj'],
        dir,
        'ASHFOX_NATIVE_CONFORMANCE_OK',
      );
      dotnetDigest = extractRawGlbDigest(dotnetOutput, 'dotnet');
      assert.equal(dotnetDigest, expectedDigest, '.NET raw GLB digest mismatch');
    }
    if (godotDigest && dotnetDigest)
      assert.equal(godotDigest, dotnetDigest, 'Godot and .NET consumed different raw GLB bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
