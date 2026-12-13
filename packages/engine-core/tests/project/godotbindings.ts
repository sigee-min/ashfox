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
    .replace('subject: Node3D = null', 'subject')
    .replaceAll(': Camera3D', ': Variant')
    .replace(': CameraAttributesPractical', ': Variant')
    .replace(': Array[CompositorEffect]', ': Array')
    .replace(': Vector2 =', ': Variant =')
    .replace('candidate is Camera3D', 'candidate != null')
    .replaceAll(' is ShaderMaterial', ' != null')
    .replaceAll(' as ShaderMaterial', '')
    .replaceAll('effects.append(', 'effects.push(')
    .replaceAll('stage.get(', 'gd_get(stage, ')
    .replace('stack.find(', 'stack.indexOf(')
    .replace('stack.insert(index, ', 'stack.splice(index, 0, ')
    .replace('grade: CompositorEffect = effects.back()', 'grade := effects.at(-1)')
    .replace('(grade as WorldGrade)', 'grade')
    .replace(
      '_original_compositor.compositor_effects + effects',
      '_original_compositor.compositor_effects.concat(effects)',
    )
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

function cameraFixture(source: string, count: number) {
  const materials = receivers(count);
  const focus: unknown[] = [];
  const environment = { compositor: { compositor_effects: [{ host: true }] as object[] } };
  const post = {
    resets: 0,
    reset_history() {
      this.resets++;
    },
    configure: (_intent: object, _tier: object, uv: unknown) => focus.push(uv),
  };
  const fields = {
    ...bindings,
    ...materials.fields,
    _disposed: false,
    ...stageFields(),
    _tier: LOOK_QUALITY_TIERS.high,
    _world_env: environment,
    _camera_effect: null,
    _camera_intent: {},
    _camera_subject: null,
    _camera_node: null,
    _original_attributes: null,
    _original_fov: 0,
    _ambience: null,
    _post_compositor: null,
    _original_compositor: null,
    _grade_effect: null,
    _grade_parameters: () => [],
    _restore_lens: () => {},
    root: { is_inside_tree: () => true },
    is_instance_valid: Boolean,
    CameraAttributesPractical: { new: () => ({}) },
    CameraPost: { new: () => post },
    Compositor: { new: () => ({}) },
    WorldGrade: { new: () => ({}) },
    AshfoxWorldWire: { camera_error: (value: object) => ('duplicate' in value ? '' : 'invalid') },
    push_error: () => {},
    Vector2: {},
  };
  const view = new Function(...Object.keys(fields), source + '\nreturn View;')(
    ...Object.values(fields),
  ) as {
    set_camera(record: object, subject: object): boolean;
    _update_view(dt: number, point: object, candidate: object): void;
    _attach_post(): void;
    _apply_atmosphere_stage(): void;
    _detach_post(): void;
  };
  const original = environment.compositor;
  view._attach_post();
  return { view, environment, focus, post, materials, original };
}

function subjectChanges(source: string, count: number) {
  const { view, environment, focus, post, materials, original } = cameraFixture(source, count);
  const stack = environment.compositor;
  const reflection = { reflection: true };
  const volume = { volume: true };
  stack.compositor_effects.unshift(reflection);
  stack.compositor_effects.push(volume);
  const camera = { fov: 0, is_position_behind: () => false, unproject_position: (p: object) => p };
  const record = testCamera(0, { preset: 'portrait_subject' }).camera;
  const subjects = [0.25, 0.75].map((x) => ({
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
  assert.equal(environment.compositor, original);
  assert.deepEqual(original.compositor_effects, [{ host: true }]);
}

export function verifyGodotBindings(runtime: string) {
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
  for (const count of [32, 64]) subjectChanges(source, count);
}
