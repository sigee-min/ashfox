import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { generateRuntimeSdk } from '../../src';
import vectors from '../../../library/sdk/spec/ambience.vectors.json';
import { WORLD_AMBIENCE_TUNING } from '../../../library/sdk/spec/ambience';
import { LOOK_QUALITY_TIERS } from '../../../library/sdk/spec/look';
import { evaluateKernel } from './glslkernel';
import { sharedSound } from './nativewire/godotaudio';
import { verifyAmbienceMix } from './ambiencemix';
import { godotAmbience } from './nativewire/godotmix';
import {
  CAMERA_LENS_LIMITS,
  readCameraOverrides,
  readResolvedCamera,
} from '../../../library/sdk/spec/camera';
import { executeWire, maskLiterals } from './nativewire/source';
import { bindings, transpileClass, godotStops } from './nativewire/godot';
import { WORLD_WIRE_FIXTURE } from '../project/worldwirefix';
import { baseAtmosphere, NOON, testCamera } from './worldatmo';

const files = generateRuntimeSdk('godot', []);
const runtime = files.find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
const math = godotAmbience(runtime);
const near = (a: number, b: number, tolerance = vectors.tolerance) =>
  assert.ok(Math.abs(a - b) <= tolerance, `${a} differs from ${b}`);
const attenuation = (actual: Record<string, number>, expected: Record<string, number>) => {
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  for (const key of Object.keys(expected)) near(actual[key]!, expected[key]!);
};

function ambienceVectors() {
  assert.deepEqual(
    JSON.parse(runtime.match(/^const WORLD_AMBIENCE_TUNING := (.*)$/m)![1]!),
    WORLD_AMBIENCE_TUNING,
  );
  for (const v of vectors.distanceGain)
    near(math.distance_gain(v.distanceM, v.innerRadiusM, v.outerRadiusM), v.expected);
  for (const v of vectors.polylineProjection)
    assert.deepEqual(math.project(v.point, v.points, math.segments(v.points)), v.expected);
  for (const v of vectors.outdoorBedOcclusion) attenuation(math.outdoor(v.openness), v.expected);
  for (const v of vectors.crossEnclosureOcclusion)
    attenuation(
      math.boundary(v.listenerEnclosure, v.emitterEnclosure, v.enclosures.map(math.acoustic_room)),
      v.expected,
    );
  for (const v of vectors.voicePriority) near(math.priority(v.input), v.expected);
  for (const v of vectors.crossfadeAlpha)
    near(math.alpha(v.dtSeconds, v.crossfadeSeconds), v.expected);
}
function loadedRooms() {
  const adjacent = vectors.crossEnclosureOcclusion.find(
    (v) => v.listenerEnclosure === 0 && v.emitterEnclosure === 1,
  )!;
  const rooms = adjacent.enclosures.slice(0, 2);
  // Box JSON numbers so Array.has distinguishes them from integer indices until int() runs.
  const parsed: object[] = JSON.parse(JSON.stringify(rooms), (_, value) =>
    typeof value === 'number' ? Object(value) : value,
  );
  for (const input of [rooms, parsed]) {
    const loaded = input.map(math.acoustic_room);
    attenuation(math.boundary(0, 1, loaded), adjacent.expected);
    attenuation(math.boundary(1, 0, loaded), adjacent.expected);
  }
  assert.match(runtime, /acoustics.append\(AmbienceMath.acoustic_room\(room\)\)/);
  assert.match(runtime, /AmbienceMath.boundary\(room, bus, acoustics\)/);
}

function weatherBeds() {
  const storm = { preset: 'unseen_storm', region: 'weather:rain' };
  const ordinary = { preset: 'rain_bed', region: 'exterior' };
  for (const rain of [0, 0.5, 1]) {
    near(math.rain_gate(storm, rain), rain);
    near(math.rain_gate(ordinary, rain), 1);
    near(math.rain_gate({ preset: 'point' }, rain), 1);
  }
  assert.match(runtime, /var wet: float = AmbienceMath.rain_gate\(s, frame.rain\)/);
}

function probeStops() {
  const probe = fs.readFileSync(path.join(__dirname, 'viewprobe.gd'), 'utf8');
  const browser = fs.readFileSync(path.join(__dirname, 'ambrender.js'), 'utf8');
  const stops: number[] = JSON.parse(browser.match(/^const stops = (.*);$/m)![1]!);
  const matches = godotStops(probe);
  assert.match(probe, /not _matches_stops\(reference.stops\)/);
  assert.ok(matches(stops));
  assert.ok(!matches(stops.slice(1)));
  assert.ok(!matches([...stops, 39]));
  assert.ok(!matches([...stops.slice(0, -1), 39.5]));
  assert.ok(!matches(['-4', ...stops.slice(1)]));
}

function cameraReader() {
  const wire = runtime
    .split('class AshfoxWorldWire:')[1]!
    .split('\n\tstatic func _camera_records_error')[0]!;
  const masked = maskLiterals(
    wire
      .replace(/\n\tstatic func _chunks_error[\s\S]*?(?=\n\tconst LENS )/, '')
      .replace(/^\t*#.*$/gm, ''),
  );
  const source = masked.restore(transpileClass('AshfoxWorldWire', masked.code.split('\n')));
  const { camera } = testCamera();
  return executeWire(source, bindings, 'AshfoxWorldWire.camera_error(JSON.parse(json))', [
    ...Object.keys(camera),
    ...Object.keys(camera.exposure),
    ...Object.keys(CAMERA_LENS_LIMITS),
  ]);
}

function cameraPrecision(shader: string) {
  const native = cameraReader();
  const { camera } = testCamera(0, { focus: 'distance', aperture: 2 });
  assert.match(runtime, /tier\.dofTaps, intent\.maxCocPx, intent\.aperture, intent\.distance/);
  const max = new Float32Array(new Uint32Array([0x7f7fffff]).buffer)[0]!;
  for (const aperture of [2 ** -64, 2, max]) {
    assert.equal(readCameraOverrides({ aperture }).aperture, aperture);
    for (const distance of [2 ** -149, 4, max / 2, max]) {
      const record = { ...camera, distance, aperture };
      assert.equal(native(JSON.stringify(record)), null);
      assert.equal(readCameraOverrides({ distance }).distance, distance);
      const lens = readResolvedCamera(record);
      for (const depth of [1, 64, max]) {
        const packed = Float32Array.of(depth, lens.distance, 0.04, lens.aperture, 45000);
        assert.ok(packed.every(Number.isFinite));
        const radius = Number(
          evaluateKernel(shader, 'ashfoxCircleOfConfusion', [...packed], {}, Math.fround),
        );
        assert.ok(Number.isFinite(radius));
        if (distance >= max / 2 && depth < max) near(radius * aperture, -36 / depth, 1e-4);
        if (distance === 4 && depth === 1) near(radius * aperture, -108 / 3.96, 1e-4);
      }
    }
  }
  assert.match(runtime, /tier.dofScale if intent.maxCocPx > 0 else 0.0/);
  for (const maxCocPx of [0, 2 ** -115]) {
    const record = { ...camera, maxCocPx };
    assert.equal(native(JSON.stringify(record)), null);
    assert.equal(readCameraOverrides({ max_coc_px: maxCocPx }).max_coc_px, maxCocPx);
    const packed = Math.fround(readResolvedCamera(record).maxCocPx);
    const radius = Math.fround(packed / 1080);
    if (maxCocPx === 0) assert.equal(radius, 0);
    else assert.ok(radius >= 2 ** -126);
  }
  for (const [field, values] of Object.entries({
    aperture: [2 ** -150, 1e-38, 2 ** -65, max * (1 + Number.EPSILON), 1e40],
    distance: [2 ** -150, max * (1 + Number.EPSILON), 1e40],
    maxCocPx: [1e-50, 2 ** -149, 2 ** -116],
  })) {
    for (const value of values) {
      const patch = { [field === 'maxCocPx' ? 'max_coc_px' : field]: value };
      const record = { ...camera, [field]: value };
      assert.match(native(JSON.stringify(record)) ?? '', new RegExp(field));
      assert.throws(() => readResolvedCamera(record), new RegExp(field));
      assert.throws(() => readCameraOverrides(patch), new RegExp(field));
    }
  }
  const mismatch = {
    ...camera,
    exposure: { ...camera.exposure, targetEv: camera.exposure.targetEv + 1e-13 },
  };
  assert.match(native(JSON.stringify(mismatch)) ?? '', /targetEv/);
  assert.throws(() => readResolvedCamera(mismatch), /targetEv/);
}

function cameraHistory(shader: string) {
  const post = runtime.slice(
    runtime.indexOf('class CameraPost:'),
    runtime.indexOf('\tfunc read_lens_state('),
  );
  assert.match(
    post,
    /_lock\.lock\(\)\s+_params = PackedFloat32Array\(\[[^\]]*\]\)\s+_configured_generation = _pending_generation\s+_lock\.unlock\(\)/,
  );
  assert.match(
    post,
    /_lock\.lock\(\)\s+var params: PackedFloat32Array = _params\.duplicate\(\)\s+var generation: int = _configured_generation\s+_lock\.unlock\(\)/,
  );
  assert.match(post, /_render_view\(buffers, index, params.duplicate\(\), generation, size\)/);
  assert.match(post, /params: PackedFloat32Array, generation: int, size: Vector2i/);
  assert.match(post, /params\[2\] = _history_reset\(view, generation\)/);
  assert.match(post, /_params = PackedFloat32Array\(\[\s+0, dt, 0, float\(e.mode == "auto"\)/);
  assert.match(shader, /float stage, dt, reset, automatic;/);
  assert.match(shader, /focus = track && c.reset == 0.0/);
  assert.match(shader, /ev = c.reset > 0.0/);

  const boundary = 2 ** 24;
  assert.equal(Math.fround(boundary), Math.fround(boundary + 1));
  const views = [{ generation: -1 }, { generation: -1 }];
  const frames: number[][] = [];
  const history = cameraPost(post, boundary - 1, (index, params, generation) => {
    const view = views[index]!;
    const reset = history._history_reset(view, generation);
    frames.push([index, params[15]!, view.generation, reset]);
  });
  const data = {
    get_render_scene_buffers: () => ({
      get_view_count: () => views.length,
      get_internal_size: () => ({ x: 1920, y: 1080 }),
    }),
    get_render_scene_data: () => ({ get_cam_projection: () => ({ y: { y: 1 } }) }),
  };
  function render(distance: number, generation: number, reset: number) {
    history._render_callback(1, data);
    assert.deepEqual(
      frames.splice(0),
      views.map((_, i) => [i, distance, generation, reset]),
    );
  }
  for (let generation = boundary - 1; generation <= boundary + 2; generation++) {
    const distance = generation - boundary + 4;
    if (generation > boundary - 1) {
      history.reset_history();
      render(distance - 1, generation - 1, 0);
    }
    const { camera } = testCamera(0, { focus: 'distance', distance });
    history.configure(camera, Object.values(LOOK_QUALITY_TIERS)[0]!, { x: -1, y: -1 }, 0.01, {
      near: 0.1,
      far: 100,
    });
    render(distance, generation, 1);
    render(distance, generation, 0);
  }
}

// Execute the emitted publication and callback paths up to the GPU boundary.
function cameraPost(
  post: string,
  initial: number,
  renderView: (index: number, params: Float32Array, generation: number) => void,
) {
  const params = post.slice(post.indexOf('\tvar _lock:'), post.indexOf('\tfunc _prepare('));
  const callback = post.slice(post.indexOf('\tfunc _render_callback('));
  const source = (params + callback)
    .replace('var _pending_generation: int = 0', 'var _pending_generation: int = ' + initial)
    .replace(
      /: (Mutex|PackedFloat32Array|Vector2|Camera3D|RenderData|RenderSceneBuffersRD|Projection)\b/g,
      '',
    )
    .replace(' as RenderSceneBuffersRD', '')
    .replace(/PackedFloat32Array\(\[[\s\S]*?\]\)/, (array) => array.replace(/\s+/g, ' '))
    .replaceAll('.duplicate()', '.slice()');
  const code = transpileClass('History', source.split('\n'));
  const primitives = {
    ...bindings,
    Mutex: { new: () => ({ lock() {}, unlock() {} }) },
    PackedFloat32Array: (values: number[] = []) => new Float32Array(values),
    EFFECT_CALLBACK_TYPE_POST_TRANSPARENT: 1,
    _prepare: () => true,
    _render_view: (_buffers: object, index: number, params: Float32Array, generation: number) =>
      renderView(index, params, generation),
  };
  return new Function(...Object.keys(primitives), code + '\nreturn History;')(
    ...Object.values(primitives),
  ) as {
    reset_history(): void;
    configure(intent: object, tier: object, uv: object, dt: number, camera: object): void;
    _render_callback(kind: number, data: object): void;
    _history_reset(view: { generation: number }, generation: number): number;
  };
}

function cameraVectors() {
  const shader: string = JSON.parse(runtime.match(/^const CAMERA_COMPUTE := (.*)$/m)![1]!);
  const kernel = fs.readFileSync(
    path.resolve(__dirname, '../../../library/sdk/shader-core/camera.core.glsl'),
    'utf8',
  );
  assert.ok(shader.includes(kernel.trim()));
  cameraPrecision(shader);
  cameraHistory(shader);
  assert.match(shader, /bool track = c\.focusUv\.x >= 0\.0 && c\.lensScale > 0\.0;/);
  assert.match(shader, /float measured = track \? viewDepth\(c\.focusUv\) : c\.distanceM;/);
  for (const [name, args, result] of [
    ['ashfoxAdaptExposure', [1, -1, 3, 2, 0.25], 0.5],
    ['ashfoxAdaptExposure', [-1, 1, 3, 2, 0.25], -0.25],
    ['ashfoxMeterWeight', [[0.5, 0.5], 1], 1],
    ['ashfoxMeterWeight', [[0, 1], 1], 0.25],
    ['ashfoxMeterWeight', [[0.25, 0.75], 0], 1],
    ['ashfoxCircleOfConfusion', [4, 2, 0.04, 2, 45000], 4.591836735],
    ['ashfoxCircleOfConfusion', [1, 2, 0.04, 2, 45000], -9.18367347],
    ['ashfoxCircleOfConfusion', [2, 2, 0.04, 2, 45000], 0],
  ] as const) {
    near(Number(evaluateKernel(shader, name, [...args])), result, 1e-4);
    assert.equal(shader.split(name + '(').length, 3);
  }
  assert.equal(runtime.match(/^class CameraPost:\s+extends CompositorEffect$/gm)?.length, 1);
  for (const field of ['auto_exposure', 'dof_blur_near', 'dof_blur_far'])
    assert.ok(runtime.includes('attributes.' + field + '_enabled = false'));
  for (const token of [
    'effects.append(_camera_effect)',
    'effects.erase(_camera_effect)',
    '_rd.free_rid(view.history)',
    '_rd.free_rid(field)',
    'AudioServer.remove_bus',
    'host.configure_audio_player',
    'AudioEffectLowPassFilter.new',
    'AudioEffectReverb.new',
    '_ambience.dispose()',
    'set_quality(',
    'set_camera(',
    'ashfox.get("camera")',
  ])
    assert.ok(runtime.includes(token), token);
}
function budgets() {
  assert.deepEqual(
    JSON.parse(runtime.match(/^const LOOK_QUALITY_TIERS := (.*)$/m)![1]!),
    LOOK_QUALITY_TIERS,
  );
  for (const tier of Object.values(LOOK_QUALITY_TIERS)) {
    const n = tier.ambientVoicesMax;
    const candidates = Array.from({ length: n * 3 }, (_, key) => ({
      key,
      priority: key % 3,
    })).reverse();
    const ranked: { key: number }[] = [];
    for (const candidate of candidates)
      math.offer(ranked, { ...candidate, entry: { bed: false } }, n);
    assert.deepEqual(
      ranked.map((v) => v.key),
      Array.from({ length: n }, (_, i) => 3 * i + 2),
    );
    for (const [w, h] of [
      [1920, 1080],
      [2560, 1440],
    ] as const) {
      const pixels =
        Math.max(1, Math.floor(w * tier.dofScale)) * Math.max(1, Math.floor(h * tier.dofScale));
      const groups = Math.ceil(
        (Math.floor(w * tier.exposureMeterScale) * Math.floor(h * tier.exposureMeterScale)) / 64,
      );
      assert.ok(pixels * 32 + 16 + 8 * groups <= 32 * 1024 ** 2);
      assert.ok(groups <= 225);
      assert.ok(pixels * tier.dofTaps <= 45_000_000);
    }
  }
  for (const method of ['_push_aerial_params', '_push_wetness_params', '_apply_water_time_binding'])
    assert.equal(runtime.split('func ' + method + '(').length, 2, method);
  assert.match(
    runtime,
    /_detach_ssr\(\)\s+_tier = LOOK_QUALITY_TIERS\[quality\]\s+_push_water_param\("uWaterCausticOctaves", float\(_tier.waterCausticOctaves\)\)/,
  );
  assert.match(
    runtime,
    /if _world_env != world_env:\s+_detach_ssr\(\)\s+_detach_volume\(\)\s+_detach_camera\(\)/,
  );
  assert.match(runtime, /mix.rank\(point, room, .*limit, _eligible\)/);
  assert.match(runtime, /if voices.size\(\) >= limit:\s+break/);
  assert.match(runtime, /limit = tier.ambientVoicesMax/);
  assert.match(runtime, /if _tier\.volumetricScale <= 0:\s+_detach_volume\(\)/);
  assert.match(
    runtime,
    /if params\[11\] > 0:\s+_dispatch\(list, params, 1, small\)\s+_rd.compute_list_bind_uniform_set\(list, gather, 0\)\s+_dispatch\(list, params, 2, small\)/,
  );
}
export function verifyGodotView() {
  ambienceVectors();
  verifyAmbienceMix(runtime);
  loadedRooms();
  weatherBeds();
  sharedSound(runtime);
  probeStops();
  cameraVectors();
  budgets();
  const dir = process.env.ASHFOX_GODOT_VIEW;
  if (dir) writeProbe(dir);
}

function writeProbe(dir: string) {
  const { renderFixture, writeAmbiencePage } = require('./ambpage') as typeof import('./ambpage');
  const fixture = renderFixture();
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(dir, file.fileName), file.content);
  writeAmbiencePage(path.join(dir, 'audio.html'));
  const cameraSpawn = testCamera(0, { preset: 'street_level' });
  const manifest = {
    ...WORLD_WIRE_FIXTURE,
    id: 'street',
    size: 128,
    chunkSize: 64,
    chunksPerAxis: 2,
    chunks: [],
    cameraSpawn,
    atmosphere: baseAtmosphere(),
    ambience: fixture.wire,
    worldState: {
      defaultStage: 'noon',
      timeStages: [NOON],
      weatherPresets: [{ preset: 'clear', precipKind: 'none', windSpeed: 0.5, fogMultiplier: 1 }],
    },
  };
  const levels = [0.72, 0.72, 0.72, 0.045, 0.72];
  // A uniform HDR wall makes the web log-average exact at every meter scale.
  const ev = levels.map((level) => 0.25 * Math.log2(0.18 / level));
  const portrait = testCamera(0, { preset: 'portrait_subject' }).camera;
  const focal = 0.012 / Math.tan((portrait.fov * Math.PI) / 360);
  const kernel = JSON.parse(runtime.match(/^const CAMERA_COMPUTE := (.*)$/m)![1]!);
  const coc = Number(
    evaluateKernel(kernel, 'ashfoxCircleOfConfusion', [
      20,
      4,
      focal,
      portrait.aperture,
      1080 / 0.024,
    ]),
  );
  fs.writeFileSync(
    path.join(dir, 'fixture.json'),
    JSON.stringify({ assets: fixture.assets, manifest, levels, ev, portrait, coc }),
  );
  fs.copyFileSync(path.join(__dirname, 'viewprobe.gd'), path.join(dir, 'viewprobe.gd'));
  fs.writeFileSync(
    path.join(dir, 'project.godot'),
    'config_version=5\n[display]\nwindow/size/viewport_width=1920\nwindow/size/viewport_height=1080\n[audio]\ndriver/mix_rate=48000\n',
  );
}
