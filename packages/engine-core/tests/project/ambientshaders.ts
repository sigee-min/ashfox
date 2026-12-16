import assert from 'node:assert/strict';
import {
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_SPRITE_SHAPES,
  WEATHER_GRID,
  WEATHER_VOLUME,
} from '../../../../packages/library/sdk/spec/ambient';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { ambientBody, bindings, transpileClass } from '../support/nativewire/godot';
import { maskLiterals } from '../support/nativewire/source';
import { godotAmbient } from '../support/nativewire/godotambient';
import { ALL_STD_PRESETS } from '../support/worldparticles';
import { evaluateKernel } from '../support/glslkernel';

type Embedded = (key: string) => string;

// Exercise shader selection, replacement and receiver registration on the same nodes.
function materialProbe(runtime: string, embedded: Embedded) {
  const source = ['_ambient_lit', '_vfx_shader', '_bind_ambient']
    .map((name) => ambientBody(runtime, name))
    .join('\n')
    .replace('node: MultiMeshInstance3D', 'node: Node')
    .replace('-> Shader:', '-> String:')
    .replace(': Shader =', ' =')
    .replace(' as ShaderMaterial', '')
    .replace('_receivers.erase(', 'erase(')
    .replace('PARTICLE_SPRITES.find(', 'PARTICLE_SPRITES.indexOf(');
  const masked = maskLiterals(source);
  const script = masked.restore(transpileClass('Probe', masked.code.split('\n')));
  const receivers = new Set<object>();
  const tier = { ...LOOK_QUALITY_TIERS.mobile };
  const shaders = {};
  const inputs = {
    ...bindings,
    _tier: tier,
    _vfx_shaders: shaders,
    _vfx_texture: {},
    _particle_atlas: embedded('PARTICLE_ATLAS'),
    Shader: { new: () => ({}) },
    ShaderMaterial: { new: () => ({}) },
    PARTICLE_SOURCE: embedded('PARTICLE_SOURCE'),
    PARTICLE_LIT_SOURCE: embedded('PARTICLE_LIT_SOURCE'),
    PARTICLE_UNLIT_SOURCE: embedded('PARTICLE_UNLIT_SOURCE'),
    PARTICLE_SPRITES: AMBIENT_SPRITE_SHAPES,
    PARTICLE_NEAR: embedded('PARTICLE_NEAR'),
    PARTICLE_CURL: embedded('PARTICLE_CURL'),
    Vector2: Array,
    _set_particle_param: (mat: Record<string, unknown>, key: string, value: unknown) => {
      mat[key] = value;
    },
    _track_point_receiver: (mat: object) => receivers.add(mat),
    erase: (mat: object) => receivers.delete(mat),
  };
  const bind = new Function(...Object.keys(inputs), script + '\nreturn Probe._bind_ambient;')(
    ...Object.values(inputs),
  );
  return { bind, receivers, tier, shaders };
}

function distanceProbe(runtime: string) {
  const scene = godotAmbient(
    runtime,
    {
      ambientPresets: { firefly: ALL_STD_PRESETS.firefly },
      ambientEmitters: [0, 115].map((x) => ({
        shape: 'point',
        preset: 'firefly',
        position: [x, 0, 0],
        seed: String(x),
        rateScale: 1,
        stageMask: 15,
      })),
    },
    'clear',
    16384,
    LOOK_QUALITY_TIERS.mobile.ambientDistanceM,
  );
  assert.equal(scene.error, '');
  assert.deepEqual(scene.visible, [0]);
  return scene;
}

function checkQuality(runtime: string, embedded: Embedded) {
  const { bind, receivers, tier, shaders } = materialProbe(runtime, embedded);
  const node = () => ({ material_override: null as { shader: { code: string } } | null });
  const lit = node();
  const unlit = node();
  const additive = node();
  const preset = { sprite: 'puff', blend: 'alpha', lit: true };
  const scene = distanceProbe(runtime);
  for (const quality of ['mobile', 'ultra', 'mobile', 'balanced', 'ultra'] as const) {
    Object.assign(tier, LOOK_QUALITY_TIERS[quality]);
    scene.changeDistance(tier.ambientDistanceM);
    // Across x=0 the far emitter only shares the eye's cell under ultra padding.
    const view = scene.frame(-5, 0);
    assert.equal(view.visits, quality === 'ultra' ? 2 : 1);
    assert.deepEqual(
      view.rows.map((row) => row.x),
      quality === 'ultra' ? [0, 1] : [0],
    );
    bind(lit, preset);
    bind(unlit, { ...preset, lit: false });
    bind(additive, { ...preset, blend: 'additive' });
    assert.equal(receivers.size, Number(tier.ambientLit));
    assert.equal(receivers.has(lit.material_override!), tier.ambientLit);
    assert.equal(
      lit.material_override!.shader.code,
      embedded(tier.ambientLit ? 'PARTICLE_SOURCE' : 'PARTICLE_UNLIT_SOURCE'),
    );
    assert.equal(unlit.material_override!.shader.code, embedded('PARTICLE_UNLIT_SOURCE'));
    assert.equal(
      additive.material_override!.shader.code,
      embedded('PARTICLE_UNLIT_SOURCE').replace('blend_mix', 'blend_add'),
    );
  }
  assert.equal(Object.keys(shaders).length, 3);
  tier.ambientSoft = false;
  bind(lit, preset);
  assert.equal(lit.material_override!.shader.code, embedded('PARTICLE_LIT_SOURCE'));
  assert.equal(receivers.size, 1);
  assert.match(
    ambientBody(runtime, 'set_quality'),
    /_tier = LOOK_QUALITY_TIERS\[quality\][\s\S]*_sync_ambient_quality\(\)/,
  );
  assert.match(
    ambientBody(runtime, '_sync_ambient_quality'),
    /_bind_ambient\(_vfx_nodes\[key\], _vfx_bucket_presets\[key\]\)[\s\S]*update_ambient\(0.0, _vfx_camera\)/,
  );
  assert.match(
    ambientBody(runtime, '_dispose_ambient'),
    /_vfx_entries.clear\(\)\s+_vfx_bucket_presets.clear\(\)/,
  );
}

export function checkAmbientShaders(runtime: string, embedded: Embedded) {
  const unlit = embedded('PARTICLE_UNLIT_SOURCE');
  const hard = embedded('PARTICLE_LIT_SOURCE');
  const soft = embedded('PARTICLE_SOURCE');
  assert.match(unlit, /render_mode [^;]*unshaded;/);
  assert.deepEqual(unlit.match(/sampler2D \w+/g), [
    'sampler2D emitters',
    'sampler2D particle_atlas',
  ]);
  assert.doesNotMatch(unlit, /void light|point_visibility|@lighting|EMISSION/);
  for (const shader of [unlit, hard])
    assert.doesNotMatch(shader, /scene_depth|hint_depth_texture|INV_PROJECTION_MATRIX/);
  for (const shader of [soft, hard]) {
    assert.match(shader, /void light\(\)/);
    assert.match(shader, /EMISSION = rgb \* 0\.08/);
  }
  for (const shader of [unlit, hard, soft]) {
    assert.match(shader, /corner \* size \* length\(MODEL_MATRIX\[1\].xyz\) \* step/);
    assert.doesNotMatch(shader, /@soft-|@lit-|controls.w|uniform bool soft/);
  }
  for (const [kind, names] of [
    ['EMITTER', AMBIENT_EMITTER_SHAPES],
    ['SPRITE', AMBIENT_SPRITE_SHAPES],
  ] as const) {
    names.forEach((name, i) =>
      assert.ok(soft.includes(`const int ASHFOX_${kind}_${name.toUpperCase()} = ${i};`)),
    );
  }
  const weather = embedded('WEATHER_SOURCE');
  assert.deepEqual(evaluateKernel(weather, 'ashfoxSplashNormal', [0, 0, 1]), [-0, 1, -0]);
  assert.deepEqual(evaluateKernel(weather, 'ashfoxSplashNormal', [3, 4, 12]), [
    -3 / 13,
    12 / 13,
    -4 / 13,
  ]);
  for (const [gap, result] of [
    [-1, 0],
    [0, 0],
    [0.25, 0.15625],
    [0.5, 0.5],
    [2, 1],
  ] as const)
    assert.equal(evaluateKernel(soft, 'ashfoxDepthFade', [gap, 1]), result);
  assert.equal(Number(embedded('WEATHER_WIDTH')), WEATHER_VOLUME.width);
  assert.equal(Number(embedded('WEATHER_HEIGHT')), WEATHER_VOLUME.height);
  assert.equal(Number(embedded('WEATHER_BELOW')), WEATHER_VOLUME.belowCamera);
  assert.ok(runtime.includes(`const COLUMN_RES := ${WEATHER_GRID.resolution}\n`));
  assert.ok(runtime.includes(`const COLUMN_SPAN := ${WEATHER_GRID.span}.0\n`));
  assert.deepEqual(
    evaluateKernel(weather, 'ashfoxSplashEnvelope', [0.5, [0, 0, 1, 1]]),
    [1.125, 1],
  );
  assert.deepEqual(
    evaluateKernel(weather, 'ashfoxSplashEnvelope', [0.5, [0, 0, 0, 1]]),
    [1.125, 0],
  );
  assert.deepEqual(
    evaluateKernel(soft, 'ashfoxParticleVelocity', [
      [2, 4],
      [1, 0.5, 0, 0],
    ]),
    [4, 2, 0],
  );
  assert.deepEqual(
    evaluateKernel(soft, 'ashfoxParticleVelocity', [
      [-2, 4],
      [0, 0, 0, 0],
    ]),
    [1.4, -1.5, 0],
  );
  checkQuality(runtime, embedded);
}
