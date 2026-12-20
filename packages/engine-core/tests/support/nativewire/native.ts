import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
import { GAME_WIRE_LIMITS } from '../../../../../packages/library/sdk/spec/gameManifest';
import { worldModelBindings } from '../../../../../packages/library/sdk/spec/lifeModels';
import { encodeGlbContainer } from '../../../src/export/targets/gltf/mesh/glb';
import { buildWorldChunkArtifact } from '../../../src/export/targets/gltf/world/worldGltf';
import { buildDeclaredCanopyGlb } from '../../../src/export/targets/gltf/world/worldCanopy';
import { parseWorldSource } from '../../../src/project/world';
import { applyNodeTransform, parseGlb, readAccessor } from '../glb';
import { compileTestWorld } from '../world';
import { testCamera } from '../worldatmo';
import { ambienceFixture } from '../worldcases';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRuntimeSdk } from '../../../src';
import { runBrowserModule } from '../chromeHarness';
import { ALL_STD_PRESETS } from '../worldparticles';
import { wetFixture } from './wetfixture';
import type { ManifestCase } from '../gamecases';

const PREFIX = 'ASHFOX_WIRE_RESULT:';
const RAW_GLB_PREFIX = 'ASHFOX_RAW_GLB_SHA256:';

const writeDirFiles = (dir: string, entries: Readonly<Record<string, string | Uint8Array>>) => {
  for (const [rel, data] of Object.entries(entries)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
};

const probe = (command: string, args: string[]): string | null => {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10000 });
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return result.stdout.trim();
};

const spawnChecked = (command: string, args: string[], cwd: string, maxBuffer: number) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120000, maxBuffer });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, `${command}: ${output}`);
  return { stdout: result.stdout, output };
};

const run = (
  command: string,
  args: string[],
  cwd: string,
  cases: readonly ManifestCase[],
): void => {
  const { stdout } = spawnChecked(command, args, cwd, 4 * 1024 * 1024);
  const output = stdout.split('\n').find((line) => line.startsWith(PREFIX));
  assert.ok(output, `${command} returned no conformance results:\n${stdout}`);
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
const godotSoundVectors = (sound: SoundDurationVectors): SoundDurationVectors => {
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
  writeDirFiles(root, {
    'sound.json': JSON.stringify(godotSoundVectors(sound)),
    'project.godot': 'config_version=5\n[application]\nconfig/name="Ashfox wire test"\n',
    'wire.gd': script,
  });
  run(command, ['--headless', '--path', root, '--script', 'wire.gd'], root, cases);
};

const writeDotnetProject = (dir: string, name: string, framework: string): void => {
  writeDirFiles(dir, {
    'NuGet.Config': '<configuration><packageSources><clear /></packageSources></configuration>',
    [`${name}.csproj`]: `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>${framework}</TargetFramework><RestoreSources></RestoreSources><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>`,
  });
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
  writeDotnetProject(root, 'Wire', framework);
  writeDirFiles(root, {
    'sound.json': JSON.stringify(sound),
    'Wire.cs': `using System;\nusing System.Collections.Generic;\nusing System.Globalization;\nusing System.Text;\nnamespace Ashfox.Runtime {\n${source}\n}\n`,
    'Program.cs': `using System;\nusing System.IO;\nusing System.Text.Json;\nusing System.Linq;\nusing Ashfox.Runtime;\nvar corpus = JsonSerializer.Deserialize<string[]>(File.ReadAllText("corpus.json"));\nusing var sound = JsonDocument.Parse(File.ReadAllText("sound.json"));\nvar accJson = sound.RootElement.GetProperty("acceptedJson").GetString();\nif (AshfoxGameWire.ManifestError(accJson) != null) throw new Exception("accepted sound duration rejected");\nusing var exp = JsonDocument.Parse(sound.RootElement.GetProperty("expectedJson").GetString());\nforeach (var v in exp.RootElement.GetProperty("assets")[0].GetProperty("variants").EnumerateArray())\n  if (AshfoxGameWire.SoundDurationSeconds(v.GetProperty("frames").GetDouble()) != v.GetProperty("durationSeconds").GetDouble()) throw new Exception("frame-derived duration mismatch");\nforeach (var bad in sound.RootElement.GetProperty("rejectedJsons").EnumerateArray()) {\n  var err = AshfoxGameWire.ManifestError(bad.GetString());\n  if (err == null || !err.EndsWith("durationSeconds must equal frames / 48000")) throw new Exception("expected duration error: " + err);\n}\nConsole.WriteLine("${PREFIX}" + JsonSerializer.Serialize(corpus.Select((wire, i) => i == corpus.Length - 1 ? Ashfox.Runtime.Mutant.AshfoxGameWire.ManifestError(wire) : i < ${gameCount} ? AshfoxGameWire.ManifestError(wire) : AshfoxWorldWire.ManifestError(wire))));\n`,
  });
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

const nativeFixtureCommand = (
  command: string,
  args: string[],
  cwd: string,
  marker?: string,
  expectedErrors: readonly RegExp[] = [],
): string => {
  const { output } = spawnChecked(command, args, cwd, 16 * 1024 * 1024);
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
    path.resolve(__dirname, '../../../../..'),
  );
  assert.equal(status, 'ASHFOX_WATER_SHADER_OK');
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
  const { camera } = testCamera(0, { focus: 'distance' });
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  const valid: object[] = [];
  for (const distance of [2 ** -149, 4, max / 2, max]) valid.push({ ...camera, distance });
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
  for (const value of [2 ** -150, max * (1 + Number.EPSILON), 1e40]) {
    invalid.push({ field: 'distance', record: { ...camera, distance: value } });
  }
  return { valid, invalid };
}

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

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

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
  const files: Record<string, string | Uint8Array> = {
    'population.json': JSON.stringify(life),
    // Sidecars are read as bytes by the SDK, outside Godot's scene importer.
    'npcs/.gdignore': '',
    'raw/.gdignore': '',
  };
  for (const { id, clips } of worldModelBindings(life)) {
    const base = `npcs/${id}`;
    files[`${base}.glb`] = fixture.glb;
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
    files[`${base}.bat.json`] = JSON.stringify(meta);
    files[`${base}.bat.bin`] = Buffer.alloc(meta.width * meta.height * 8);
  }
  const spawn = testCamera(0, { preset: 'street_level' });
  const { camera } = testCamera(0, { preset: 'portrait_subject', fov: 32 });
  const cameraBytes = encodeGlbContainer(
    {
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
    },
    new Uint8Array(),
  );
  // Raw GLB byte fixtures live under a fixture-only .gdignore directory (matching npcs/.gdignore)
  // so editor import stays enabled for scripts/shaders while chunk_import.gd imports raw bytes.
  const rawGlb = {
    chunkPath: 'raw/chunk.glb',
    chunkBytes: fixture.glb.byteLength,
    chunkSha256: sha256Hex(fixture.glb),
    cameraPath: 'raw/camera.glb',
    cameraBytes: cameraBytes.byteLength,
    cameraSha256: sha256Hex(cameraBytes),
  };
  files['view.json'] = JSON.stringify({ spawn, ambience: audioFixture(), fov: camera.fov });
  files['raw/camera.glb'] = cameraBytes;
  files['raw/chunk.glb'] = fixture.glb;
  files['ambience.json'] = fs.readFileSync(
    path.join(__dirname, '../../../../library/sdk/spec/ambience.vectors.json'),
  );
  files['points.json'] = fs.readFileSync(
    path.join(__dirname, '../../../../library/sdk/spec/pointShadowVectors.json'),
  );
  const canopyWorld = compileTestWorld(
    parseWorldSource(
      'ashfox 1\nworld canopy_probe {\n  terrain { size = 64u; chunk_size = 32u; sea_level = 2; seed = 3; hydrology { rivers = 0; lakes = false; } }\n  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 0; climate = temperate; blend = 0; }\n}',
      'canopy_probe.ashfox',
    ),
  );
  const worldData = worldDataFixture(fixture.manifest, life);
  readWorldManifest(worldData);
  files['raw/world_canopy.glb'] = buildDeclaredCanopyGlb({
    ...canopyWorld,
    look: { ...canopyWorld.look, valleyMist: { altitude: 12, density: 0.4 } },
  })!;
  files['wet.json'] = JSON.stringify({
    manifest: fixture.manifest,
    worldData,
    look: fixture.look,
    golden: fixture.golden,
    scatterGolden: fixture.scatterGolden,
    meshopt: fixture.meshopt,
    rawGlb,
    presets: ALL_STD_PRESETS,
    cameraCases: cameraCases(),
    ambienceFixture,
  });
  writeDirFiles(dir, files);
  assert.ok(
    fs.readdirSync(dir).every((name) => !name.endsWith('.glb')),
    'raw GLB fixtures must live under a .gdignore directory, not at the project root',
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

const stat = (a: Float64Array, n: number, v: number) => {
  const [min, max, avg] = [[...a.subarray(0, n)], [...a.subarray(0, n)], [0, 0, 0]];
  for (let i = 0; i < a.length; i += n)
    for (let k = 0; k < n; k++)
      ((min[k] = Math.min(min[k]!, a[i + k]!)),
        (max[k] = Math.max(max[k]!, a[i + k]!)),
        (avg[k]! += a[i + k]!));
  return {
    min,
    max,
    avg,
    samples: [0, v >> 1, v - 1].map((i) => [i, ...a.subarray(i * n, i * n + n)]),
  };
};
const chunkRefs = (bytes: Uint8Array) => {
  const { doc, bin } = parseGlb(bytes);
  const up = new Map(doc.nodes.flatMap((n, i) => (n.children ?? []).map((c) => [c, i] as const)));
  return doc.nodes.flatMap((node, ni) => {
    if (node.mesh === undefined) return [];
    const chain: number[] = [];
    let s = 1;
    for (let c: number | undefined = ni; c !== undefined; c = up.get(c)) {
      chain.push(c);
      s *= Math.max(...(doc.nodes[c]!.scale ?? [1]).map(Math.abs));
    }
    return doc.meshes[node.mesh]!.primitives.map((p, prim) => {
      const attr = (k: string, n: number, v: number) =>
        p.attributes[k] === undefined ? null : stat(readAccessor(doc, bin, p.attributes[k]), n, v);
      const raw = readAccessor(doc, bin, p.attributes.POSITION!);
      const pos = chain.reduce((q, c) => applyNodeTransform(q, doc.nodes[c]!), raw);
      const idx = readAccessor(doc, bin, p.indices!);
      const [verts, mid] = [pos.length / 3, ((idx.length / 3) >> 1) * 3];
      const { min, max } = stat(pos, 3, verts);
      const tris = [0, mid, idx.length - 3].map((t) => [t, ...idx.subarray(t, t + 3)]);
      const idx_hash = idx.reduce((h, v) => (Math.imul(h, 31) + v) & 0x7fffffff, 0);
      return {
        node: node.name ?? '',
        prim,
        mat: doc.materials?.[p.material ?? -1]?.name ?? '',
        verts,
        count: idx.length,
        idx_hash,
        tris,
        min,
        max,
        tol: s / 32767 + 1e-3,
        norm: attr('NORMAL', 3, verts),
        uv0: attr('TEXCOORD_0', 2, verts),
        uv1: attr('TEXCOORD_1', 2, verts),
      };
    });
  });
};

/**
 * Executed native wire-conformance path in the existing gamewire CI unit.
 * Proves wire parsing, sidecar/wet UV binding, byte-identical GLB inputs across Godot and .NET,
 * and canonical quantized Meshopt chunk import through `AshfoxWorldChunkImport` (#2609).
 */
export const checkNativeWetBinding = async ({
  command: godot,
  framework,
}: ReturnType<typeof nativeTools>): Promise<void> => {
  const fixture = wetFixture();
  const fixtureDir = path.join(__dirname, '../../export/fixtures/gamewire');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-native-wet-'));
  try {
    const rawGlb = writeSharedFixtures(dir, fixture);
    const expectedDigest = `${rawGlb.chunkSha256}:${rawGlb.cameraSha256}`;
    await checkThreeWaterCompile();
    let godotDigest: string | undefined;
    let dotnetDigest: string | undefined;
    if (godot) {
      const entries: Record<string, string | Uint8Array> = {
        'project.godot':
          'config_version=5\n[application]\nconfig/name="Ashfox wet binding"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
        'bat_reject.gd': `extends SceneTree
func _initialize() -> void:
\tvar ok := AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 2)
\tok = ok and not AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 1)
\tok = ok and not AshfoxRuntime.AshfoxLifeModels._valid_bat_version("a.bat.json", 99)
\tif ok:
\t\tprint("ASHFOX_NATIVE_BAT_REJECT_OK")
\tquit(0 if ok else 1)
`,
      };
      for (const file of generateRuntimeSdk('godot')) entries[file.fileName] = file.content;
      for (const script of ['wet.gd', 'lighting.gd', 'conformance.gd', 'chunk_import.gd'])
        entries[script] = fs.readFileSync(path.join(fixtureDir, script));
      const floraSrc = `ashfox 1\nworld flora_probe {\n  import "../structures/trees/english_oak.ashfox" as english_oak;\n  terrain { size = 64u; chunk_size = 64u; sea_level = -4; seed = 7; hydrology { rivers = 0; lakes = false; } }\n  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 4; climate = temperate; blend = 0; }\n  scatter oaks { asset = english_oak; biome = [temperate_forest, temperate_grass]; density = 0.25; min_spacing = 6; avoid = [settlements, water, cliffs]; }\n}`;
      const foliage = buildWorldChunkArtifact(
        compileTestWorld(parseWorldSource(floraSrc, 'flora_probe.ashfox')),
        0,
        0,
      ).glbBytes;
      entries['raw/foliage_chunk.glb'] = foliage;
      entries['chunk_import.json'] = JSON.stringify({
        manifest: fixture.manifest,
        chunk: chunkRefs(fixture.glb),
        foliage: chunkRefs(foliage),
      });
      writeDirFiles(dir, entries);
      const stockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-stock-glb-'));
      try {
        writeDirFiles(stockDir, {
          'project.godot': 'config_version=5\n',
          'chunk.glb': fixture.glb,
        });
        const s = spawnSync(
          godot,
          ['--headless', '--editor', '--path', stockDir, '--import', '--quit'],
          { encoding: 'utf8', timeout: 120000 },
        );
        assert.match(s.stdout + s.stderr, /KHR_mesh_quantization|EXT_meshopt_compression/);
        assert.ok(s.status !== 0 || /ERROR:/i.test(s.stdout + s.stderr), s.stdout + s.stderr);
      } finally {
        fs.rmSync(stockDir, { recursive: true, force: true });
      }
      nativeFixtureCommand(
        godot,
        ['--headless', '--editor', '--path', dir, '--import', '--quit'],
        dir,
      );
      nativeFixtureCommand(
        godot,
        ['--headless', '--path', dir, '--script', 'chunk_import.gd', '--quit-after', '200'],
        dir,
        'ASHFOX_CHUNK_IMPORT_OK',
      );
      godotDigest = extractRawGlbDigest(
        nativeFixtureCommand(
          godot,
          ['--headless', '--path', dir, '--script', 'wet.gd', '--quit-after', '200'],
          dir,
          'ASHFOX_NATIVE_WET_OK',
        ),
        'godot',
      );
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
      const entries: Record<string, string | Uint8Array> = {
        'UnityStubs.cs': fs.readFileSync(path.join(fixtureDir, 'UnityStubs.cs')),
        'Program.cs': fs.readFileSync(path.join(fixtureDir, 'Conformance.cs')),
      };
      for (const file of generateRuntimeSdk('unity'))
        if (file.fileName.endsWith('.cs')) entries[file.fileName] = file.content;
      writeDirFiles(dir, entries);
      writeDotnetProject(dir, 'Conformance', framework);
      dotnetDigest = extractRawGlbDigest(
        nativeFixtureCommand(
          'dotnet',
          ['run', '--project', 'Conformance.csproj'],
          dir,
          'ASHFOX_NATIVE_CONFORMANCE_OK',
        ),
        'dotnet',
      );
      assert.equal(dotnetDigest, expectedDigest, '.NET raw GLB digest mismatch');
    }
    if (godotDigest && dotnetDigest)
      assert.equal(godotDigest, dotnetDigest, 'Godot and .NET consumed different raw GLB bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
