import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { emitShaderCore } from '../../../library/sdk/shader-core/emit';
import assert from 'node:assert/strict';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../../library/sdk/spec/look';
import { bindings, transpileClass } from '../support/nativewire/godot';
import { maskLiterals } from '../support/nativewire/source';
import { testCamera } from '../support/worldatmo';

function shadowModes(runtime: string) {
  const table = runtime.match(/^\tconst SHADOW_MODES := \{([^}]+)\}/m)![1]!;
  const modes = new Map(
    [...table.matchAll(/(\d+): DirectionalLight3D\.(SHADOW_\w+),/g)].map(
      ([, count, mode]) => [Number(count), mode] as const,
    ),
  );
  assert.equal(modes.size, 4);
  assert.match(
    runtime,
    /_sun_light\.directional_shadow_mode = SHADOW_MODES\[_tier\.csmCascades\]$/m,
  );
  const expected: Record<LookQualityTier, string> = {
    mobile: 'SHADOW_ORTHOGONAL',
    balanced: 'SHADOW_PARALLEL_2_SPLITS',
    high: 'SHADOW_PARALLEL_4_SPLITS', // No native three-split mode.
    ultra: 'SHADOW_PARALLEL_4_SPLITS',
  };
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS))
    assert.equal(modes.get(spec.csmCascades), expected[tier as LookQualityTier], tier);
}

// Execute emitted dispatch and focus logic. Model one screen axis on a unit viewport.
function cameraSource(runtime: string) {
  const names = [
    '_initialize_look',
    'configure_world_atmosphere',
    '_restore_lens',
    '_detach_camera',
    'set_camera',
    '_focus_uv',
    '_update_view',
    '_attach_post',
    '_detach_post',
    '_apply_atmosphere_stage',
    '_push_aerial_params',
    '_push_wetness_params',
  ];
  const methods = names.map((name) => {
    const start = runtime.indexOf('\tfunc ' + name + '(');
    assert.ok(start >= 0, name);
    return runtime.slice(start).match(/^[^\n]+(?:\n\t\t[^\n]*)*/u)![0];
  });
  const masked = maskLiterals(methods.join('\n'));
  let id = 0;
  const code = masked.code
    .replace(/(sun_light|world_env|sky_shader): \w+ = null/g, '$1')
    .replace(
      /manifest\.get\((\w+), \{\}\)\.get\((\w+), \{\}\)/,
      'gd_get(gd_get(manifest, $1, {}), $2, {})',
    )
    .replace('subject: Node3D = null', 'subject')
    .replaceAll(': Camera3D', ': Variant')
    .replace(': CameraAttributesPractical', ': Variant')
    .replace(': Vector2 =', ': Variant =')
    .replace('candidate is Camera3D', 'candidate != null')
    .replaceAll(' is ShaderMaterial', ' != null')
    .replaceAll(' as ShaderMaterial', '')
    .replaceAll('effects.append(', 'effects.push(')
    .replaceAll('stage.get(', 'gd_get(stage, ')
    .replace('compositor_effects.duplicate()', 'compositor_effects.slice()')
    .replace(
      'effects == _original_compositor.compositor_effects',
      'sameEffects(effects, _original_compositor.compositor_effects)',
    )
    .replace('effects.find(', 'effects.indexOf(')
    .replace('effects.insert(index, ', 'effects.splice(index, 0, ')
    .replaceAll('effects.erase(', 'erase(effects, ')
    .replace('(_grade_effect as WorldGrade)', '_grade_effect')
    .replace(
      'camera.unproject_position(target) / camera.get_viewport().get_visible_rect().size',
      'camera.unproject_position(target)',
    )
    .replace(
      /^(\t+)((?:[\w.]+)\(.*\))$/gm,
      (_, indent: string, call: string) => indent + 'var call' + id++ + ' := ' + call,
    );
  return masked.restore(transpileClass('View', code.split('\n')));
}

type Receiver = { writes: number };
function receivers(count: number) {
  const group = () => Array.from({ length: count }, () => ({ writes: 0 }));
  const terrain = group(),
    flora = group(),
    water = group(),
    crowd = group();
  const base = { writes: 0 };
  const write = (mat: Receiver) => mat.writes++;
  const list = (mats: Receiver[]) => mats.forEach(write);
  return {
    surfaces: [...terrain, ...flora, ...water, base],
    crowd,
    fields: {
      _terrain_arr_mats: terrain,
      _flora_mats: flora,
      _water_shader_mats: water,
      _water_material: base,
      _bound_crowds: [{ node: {}, materials: crowd }],
      _push_aerial_to_list: list,
      _push_wetness_to_list: list,
      _apply_aerial_params_to_mat: write,
      _apply_wetness_params_to_mat: write,
      _apply_crowd_wetness_params_to_mat: write,
    },
  };
}

// Supply stage inputs and stub renderer calls at the boundary of the material dispatch.
function stageFields() {
  const stage = { fogDensity: 0.002 };
  return {
    _look: { exposureEv: 0 },
    _resolve_active_stage: () => stage,
    _resolve_sun: () => ({}),
    _resolve_fill: () => ({}),
    _active_weather_mult: () => 1,
    _bind_lighting: () => {},
    _push_sky_params: () => {},
    _aerial_sun_dir: {},
    _aerial_sky_color: null,
    _aerial_horizon_color: null,
    _aerial_fog_color: null,
    _aerial_fog_density: 0,
    _flora_sun_dir: null,
    _has_aerial_params: false,
    WORLD_ATMO_TUNING: {},
    Color: () => ({ lerp: () => ({}) }),
  };
}

function cameraFixture(source: string, count: number, spawn?: object) {
  const materials = receivers(count);
  const focus: unknown[] = [];
  const environment = { compositor: { compositor_effects: [{ host: true }] as object[] } };
  const post = {
    disposals: 0,
    dispose() {
      this.disposals++;
    },
    resets: 0,
    reset_history() {
      this.resets++;
    },
    configure: (_intent: object, _tier: object, uv: unknown) => focus.push(uv),
  };
  const fields = cameraFields(materials, environment, post, spawn);
  const view = new Function(
    ...Object.keys(fields),
    source + '\nreturn { ...View, supplyLook: look => { _look = look; } };',
  )(...Object.values(fields)) as {
    supplyLook(look: object): void;
    set_camera(record: object, subject: object | null): boolean;
    _update_view(dt: number, point: object, candidate: object): void;
    _attach_post(): void;
    _apply_atmosphere_stage(): void;
    _detach_post(): void;
    _restore_lens(): void;
    _detach_camera(): void;
    _initialize_look(quality: string): void;
    configure_world_atmosphere(sun: null, env: object): void;
  };
  const original = environment.compositor;
  if (spawn) view._initialize_look('high');
  else view._attach_post();
  return { view, environment, focus, post, materials, original };
}

function cameraFields(
  materials: ReturnType<typeof receivers>,
  environment: object,
  post: object,
  spawn?: object,
) {
  return {
    ...bindings,
    ...materials.fields,
    _disposed: false,
    ...stageFields(),
    _tier: LOOK_QUALITY_TIERS.high,
    manifest: { cameraSpawn: { camera: { duplicate: () => spawn } } },
    LOOK_QUALITY_TIERS,
    _sun_light: null,
    _configure_sky: () => {},
    _detach_ssr: () => {},
    _detach_volume: () => {},
    _world_env: spawn ? null : environment,
    _camera_effect: null,
    _camera_intent: {},
    _camera_subject: null,
    _camera_node: null,
    _original_attributes: null,
    _original_fov: 0,
    _ambience: null,
    _post_compositor: null,
    _original_compositor: null,
    sameEffects: (a: object[], b: object[]) =>
      a.length === b.length && a.every((effect, i) => effect === b[i]),
    _grade_effect: null,
    _grade_parameters: () => [],
    erase: (effects: object[], effect: object) => {
      const index = effects.indexOf(effect);
      if (index >= 0) effects.splice(index, 1);
    },
    root: { is_inside_tree: () => true },
    is_instance_valid: Boolean,
    CameraAttributesPractical: { new: () => ({}) },
    CameraPost: { new: () => post },
    Compositor: { new: () => ({ compositor_effects: [] }) },
    WorldGrade: { new: () => ({}) },
    AshfoxWorldWire: { camera_error: (value: object) => ('duplicate' in value ? '' : 'invalid') },
    push_error: () => {},
    Vector2: (x: number, y: number) => ({ x, y }),
  };
}

function subjectChanges(source: string, count: number) {
  const { view, environment, focus, post, materials, original } = cameraFixture(source, count);
  const stack = environment.compositor;
  const reflection = { reflection: true };
  const volume = { volume: true };
  stack.compositor_effects.unshift(reflection);
  stack.compositor_effects.push(volume);
  const camera = {
    fov: 0,
    is_position_in_frustum: () => true,
    unproject_position: (p: object) => p,
  };
  const record = testCamera(0, { preset: 'portrait_subject' }).camera;
  const subjects = [0.25, 0.75].map((x) => ({
    is_inside_tree: () => true,
    global_position: {
      x,
      clamp() {
        return this;
      },
    },
  }));
  for (const subject of [...subjects, ...subjects]) {
    const resets = post.resets;
    assert.ok(view.set_camera({ duplicate: () => record }, subject));
    assert.equal(view.set_camera({}, {}), false);
    view._update_view(1 / 60, {}, camera);
    assert.equal(post.resets, resets + 1);
    assert.equal(camera.fov, record.fov);
    assert.equal(focus.at(-1), subject.global_position);
    assert.equal(environment.compositor, stack);
    assert.deepEqual(stack.compositor_effects, [
      reflection,
      { host: true },
      post,
      { camera: post },
      volume,
    ]);
  }
  const { surfaces, crowd } = materials;
  assert.ok([...surfaces, ...crowd].every((mat) => mat.writes === 0));
  view._attach_post();
  assert.equal(stack.compositor_effects.length, 5);
  view._apply_atmosphere_stage();
  assert.ok(surfaces.every((mat) => mat.writes === 2));
  assert.ok(crowd.every((mat) => mat.writes === 1));
  view._detach_post();
  assert.equal(environment.compositor, stack);
  assert.deepEqual(original.compositor_effects, [{ host: true }]);
  assert.deepEqual(stack.compositor_effects, [reflection, { host: true }, volume]);
}

function subjectClipping(source: string) {
  const { view, focus } = cameraFixture(source, 2);
  const record = testCamera(0, { preset: 'portrait_subject' }).camera;
  const center = {
    x: 0.5,
    y: 0.5,
    clamp() {
      return this;
    },
  };
  const fallback = { x: -1, y: -1 };
  const far = 100;
  let depth = far - 1;
  let attached = true;
  let projections = 0;
  const camera = {
    is_position_in_frustum: (point: { z: number }) => -point.z <= far,
    unproject_position() {
      projections++;
      return center;
    },
  };
  const subject = {
    is_inside_tree: () => attached,
    get global_position() {
      assert.ok(attached, 'detached subjects have no global transform');
      return { x: 0, y: 0, z: -depth };
    },
  };
  assert.ok(view.set_camera({ duplicate: () => record }, subject));
  function frame(expected: object) {
    view._update_view(1 / 60, {}, camera);
    assert.deepEqual(focus.at(-1), expected);
  }
  frame(center);
  depth = far + 1;
  frame(fallback);
  depth = far - 1;
  frame(center);
  attached = false;
  frame(fallback);
  assert.equal(projections, 2);
}

function cameraOnly(source: string) {
  const spawn = testCamera().camera;
  const { view, environment, focus, post } = cameraFixture(source, 2, spawn);
  const attributes = {};
  const camera = { fov: 85, attributes };
  view._update_view(1 / 60, {}, camera);
  assert.notEqual(spawn.fov, 85);
  assert.equal(camera.fov, spawn.fov);
  const override = { ...spawn, fov: 43 };
  assert.notEqual(override.fov, spawn.fov);
  assert.ok(view.set_camera({ duplicate: () => override }, null));
  view._update_view(1 / 60, {}, camera);
  assert.equal(camera.fov, override.fov);
  assert.equal(camera.attributes, attributes);
  assert.equal(focus.length, 0);
  view.supplyLook({ exposureEv: 0 });
  view.configure_world_atmosphere(null, environment);
  assert.equal(camera.fov, override.fov);
  view._update_view(1 / 60, {}, camera);
  assert.equal(camera.fov, override.fov);
  assert.equal(focus.length, 1);
  assert.notEqual(camera.attributes, attributes);
  view._restore_lens();
  view._detach_camera();
  assert.equal(post.disposals, 1);
  assert.equal(camera.fov, 85);
  assert.equal(camera.attributes, attributes);
}

function swapCompositor(source: string, refresh: 'environment' | 'view' | 'setter') {
  const { view, environment, original, post } = cameraFixture(source, 2);
  const camera = { fov: 77 };
  assert.ok(view.set_camera({ duplicate: () => testCamera().camera }, null));
  view._update_view(1 / 60, {}, camera);
  const active = environment.compositor;
  assert.deepEqual(active.compositor_effects, [{ host: true }, post, { camera: post }]);
  const replacement = { compositor_effects: [{ other: true }] };
  environment.compositor = replacement;
  for (let i = 0; i < 2; i++) {
    if (refresh === 'environment') view.configure_world_atmosphere(null, environment);
    else if (refresh === 'setter')
      assert.ok(view.set_camera({ duplicate: () => testCamera().camera }, null));
    else view._update_view(1 / 60, {}, camera);
    assert.notEqual(environment.compositor, replacement);
    assert.deepEqual(active.compositor_effects, [{ host: true }]);
    assert.deepEqual(original.compositor_effects, [{ host: true }]);
    assert.deepEqual(environment.compositor.compositor_effects, [
      { other: true },
      post,
      { camera: post },
    ]);
  }
  const next = environment.compositor;
  if (refresh === 'view') environment.compositor = original;
  view._restore_lens();
  view._detach_camera();
  assert.equal(post.disposals, 1);
  assert.deepEqual(original.compositor_effects, [{ host: true }]);
  assert.equal(environment.compositor, refresh === 'view' ? original : replacement);
  assert.deepEqual(next.compositor_effects, [{ other: true }]);
  assert.deepEqual(replacement.compositor_effects, [{ other: true }]);
}

function sharedCompositor(source: string) {
  const first = cameraFixture(source, 2, testCamera().camera);
  const second = cameraFixture(source, 2, testCamera().camera);
  const hosts = [{ before: true }, { after: true }];
  const shared = { compositor_effects: [...hosts] };
  first.environment.compositor = second.environment.compositor = shared;
  function configure({ view, environment }: typeof first) {
    view.supplyLook({ exposureEv: 0 });
    view.configure_world_atmosphere(null, environment);
    view._update_view(1 / 60, {}, { fov: 72 });
    return environment.compositor;
  }
  const a = configure(first);
  assert.equal(second.environment.compositor, shared);
  assert.deepEqual(shared.compositor_effects, hosts);
  const b = configure(second);
  assert.notEqual(a, b);
  assert.deepEqual(a.compositor_effects, [...hosts, first.post, { camera: first.post }]);
  assert.deepEqual(b.compositor_effects, [...hosts, second.post, { camera: second.post }]);
  const reversed = [...hosts].reverse();
  const replacement = { compositor_effects: [...reversed] };
  first.environment.compositor = replacement;
  const next = configure(first);
  assert.deepEqual(a.compositor_effects, hosts);
  assert.deepEqual(replacement.compositor_effects, reversed);
  assert.deepEqual(next.compositor_effects, [...reversed, first.post, { camera: first.post }]);
  first.view._detach_camera();
  assert.equal(first.environment.compositor, replacement);
  assert.deepEqual(next.compositor_effects, reversed);
  assert.equal(second.environment.compositor, b);
  assert.deepEqual(b.compositor_effects, [...hosts, second.post, { camera: second.post }]);
  second.view._detach_camera();
  assert.equal(second.environment.compositor, shared);
  assert.deepEqual(b.compositor_effects, hosts);
  assert.deepEqual(shared.compositor_effects, hosts);
  assert.equal(first.post.disposals, 1);
  assert.equal(second.post.disposals, 1);
}

export function verifyGodotBindings(runtime: string) {
  const kernel = emitShaderCore(
    'surface',
    readFileSync(resolve(__dirname, '../../../library/sdk/shader-core/surface.core.glsl'), 'utf8'),
    'gdshader',
  );
  for (const label of ['ASHFOX_TERRAIN_ARRAY_SHADER', 'ASHFOX_WORLD_SCATTER_SHADER']) {
    const line = runtime.split('\n').find((row) => row.startsWith('const ' + label + ' := '))!;
    const shader = JSON.parse(line.slice(line.indexOf(':= ') + 3)) as string;
    assert.ok(shader.includes(kernel));
    if (label === 'ASHFOX_WORLD_SCATTER_SHADER') {
      assert.match(shader, /atlas_slot = CUSTOM2.x;[\s\S]*surfaceAtlas\(atlas_slot,/);
      assert.match(shader, /surfaceRects\[int\(source\)\]/);
      assert.doesNotMatch(shader, /for\s*\([^)]*surfaceCount/);
      for (const map of ['roughness', 'metallic', 'emission', 'ao'])
        assert.ok(shader.includes('layer >= 0.0 ? textureGrad(actor_' + map + '_tex, uv, dx, dy)'));
    } else {
      assert.match(
        shader,
        /dFdx\(uv\)[\s\S]*dFdy\(wp\)[\s\S]*normalize\(v\) \* tilt.y\) \* sign\(det\)/,
      );
      assert.match(shader, /mat3\(VIEW_MATRIX\) \* surfaceTilt\(tilt.xy, UV, v_wet_world_pos\)/);
    }
    assert.equal(shader.match(/void light\(\)/g)?.length, 1);
    assert.match(shader, /surfaceFace\(CUSTOM3.zw, CUSTOM1\)/);
    assert.match(shader, /voxel_optics = optics;/);
    assert.match(shader, /SPECULAR_LIGHT \+= LIGHT_COLOR \* response/);
    assert.match(shader, /surfaceFinish\(v_wet_world_pos/);
    assert.match(shader, /CLEARCOAT = optics.z/);
    assert.match(shader, /CLEARCOAT_ROUGHNESS = optics.w/);
  }
  assert.match(runtime, /get\("ashfoxTerrainArray", \{\}\)/);
  assert.match(runtime, /atlas.get\("layers", \[\]\)/);
  assert.match(runtime, /_bind_surface_layers\(sm, atlas\)/);

  assert.match(runtime, /attrs\["_POM_BOUNDS"\][\s\S]*arrays\[Mesh.ARRAY_CUSTOM2\] = _atlas_slots/);
  shadowModes(runtime);
  assert.match(
    runtime,
    /func apply_glb_look\([\s\S]*?_attach_post\(\)\s+_apply_atmosphere_stage\(\)\s+return true/,
  );
  assert.match(
    runtime,
    /func _apply_atmosphere_stage\([\s\S]*?_bind_lighting\(sun, fill\)\s+_push_aerial_params\(\)/,
  );
  const source = cameraSource(runtime);
  sharedCompositor(source);
  cameraOnly(source);
  subjectClipping(source);
  for (const refresh of ['environment', 'view', 'setter'] as const) swapCompositor(source, refresh);
  for (const count of [32, 64]) subjectChanges(source, count);
}
