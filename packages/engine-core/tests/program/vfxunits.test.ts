import assert from 'node:assert/strict';
import { bedrockSpawnWindow, lowerBedrockParticles } from '../../src/vfx/bedrock';
import { compileVfxRecipe } from '../../src/vfx/compile';
import { VFX_UNIT_SCALE, type VfxEmitterSpec, type VfxRecipe } from '../../src/vfx/contract';
import { VFX_SHOWCASE_PRESETS } from '../../src/vfx/presets';

// Bedrock/glTF unit and timing parity (#R2-25, #R2-26): every authored length, speed and
// acceleration crosses into blocks through VFX_UNIT_SCALE in both backends, and the Bedrock
// emitter reproduces the baked start time, birth spread and lifetime range.

type Components = Record<string, any>;

const base = Object.values(VFX_SHOWCASE_PRESETS).find((r) => r.emitters.length > 0)!;

const emitterOf = (patch: Partial<VfxEmitterSpec>): VfxEmitterSpec =>
  ({
    ...base.emitters[0]!,
    shape: 'point',
    shapeParams: undefined,
    startTime: 0,
    endTime: 1.2,
    lifeMin: 1,
    lifeMax: 1,
    speedMin: 0,
    speedMax: 0,
    gravity: 0,
    drag: 0,
    turbulence: undefined,
    vortex: undefined,
    ground: undefined,
    count: 64,
    ...patch,
  }) as VfxEmitterSpec;

const both = (emitter: VfxEmitterSpec, loop: VfxRecipe['loop'] = base.loop) => {
  const recipe: VfxRecipe = {
    ...base,
    loop,
    durationSeconds: 3,
    elements: [],
    emitters: [emitter],
  };
  const burst = compileVfxRecipe(recipe).particleBursts[0]!;
  const c = lowerBedrockParticles(recipe).particles[0]!.spec.particle_effect
    .components as Components;
  return { burst, c };
};

/** Bounds of the baked burst in GLB blocks (the GLB scales authored pixels by VFX_UNIT_SCALE). */
const blocks = (v: readonly number[]): number[] => v.map((x) => x * VFX_UNIT_SCALE);

/** `math.random(a, b)` bounds of a lowered Molang range. */
const range = (expr: string): [number, number] => {
  const m = /^math\.random\(([-\d.e]+), ([-\d.e]+)\)$/.exec(expr);
  assert.ok(m, `expected a math.random range, got ${expr}`);
  return [Number(m[1]), Number(m[2])];
};

const evalShape = (expr: string | number, r: readonly [number, number, number]): number => {
  if (typeof expr === 'number') return expr;
  const js = expr
    .replaceAll('variable.particle_random_1', String(r[0]))
    .replaceAll('variable.particle_random_2', String(r[1]))
    .replaceAll('variable.particle_random_3', String(r[2]))
    .replaceAll('math.cos(', 'cosd(')
    .replaceAll('math.sin(', 'sind(')
    .replaceAll('math.', 'Math.');
  const cosd = (d: number): number => Math.cos((d * Math.PI) / 180);
  const sind = (d: number): number => Math.sin((d * Math.PI) / 180);
  return new Function('cosd', 'sind', `return ${js};`)(cosd, sind) as number;
};

const within = (actual: number, expected: number, rel: number, what: string): void =>
  assert.ok(
    Math.abs(actual - expected) <= Math.abs(expected) * rel + 1e-6,
    `${what}: ${actual} vs ${expected}`,
  );

// 1. Spawn radius: a still sphere fills the same block radius in both backends.
{
  const { burst, c } = both(emitterOf({ shape: 'sphere', shapeParams: { radius: 24 } }));
  const shape = c['minecraft:emitter_shape_custom'];
  const edge = Math.hypot(...shape.offset.map((e: string) => evalShape(e, [0.5, 0, 1])));
  within(edge, 24 * VFX_UNIT_SCALE, 1e-6, 'bedrock sphere radius');
  const reach = Math.max(...blocks(burst.boundsMax), ...blocks(burst.boundsMin).map(Math.abs));
  assert.ok(reach <= edge + 1e-6, `glTF burst ${reach} escapes the Bedrock radius ${edge}`);
  assert.ok(reach >= edge * 0.8, `glTF burst ${reach} under-fills the Bedrock radius ${edge}`);
}

// 2. Speed: a fixed-speed point burst travels speed * life blocks in both backends.
{
  const { burst, c } = both(emitterOf({ speedMin: 32, speedMax: 32 }));
  const [lo, hi] = range(c['minecraft:particle_initial_speed']);
  const [lifeLo, lifeHi] = range(c['minecraft:particle_lifetime_expression'].max_lifetime);
  assert.deepEqual([lo, hi, lifeLo, lifeHi], [2, 2, 1, 1]);
  let reach = 0;
  for (const track of burst.tracks) {
    for (const p of track.position.values) reach = Math.max(reach, Math.hypot(...blocks(p)));
  }
  within(reach, hi * lifeHi, 0.02, 'glTF reach vs Bedrock speed * lifetime');
}

// 3. Gravity: a still point burst falls 0.5 * g * t^2 blocks in both backends.
{
  const { burst, c } = both(emitterOf({ gravity: -40 }));
  const accel = c['minecraft:particle_motion_dynamic'].linear_acceleration as number[];
  assert.deepEqual(accel, [0, -40 * VFX_UNIT_SCALE, 0]);
  within(blocks(burst.boundsMin)[1]!, 0.5 * accel[1]! * 1 * 1, 0.02, 'glTF fall vs Bedrock');
}

// 4. Timing: a delayed emitter starts, spreads births and ranges lifetimes identically.
{
  const emitter = emitterOf({ startTime: 0.5, endTime: 2.5, lifeMin: 0.4, lifeMax: 0.9 });
  const { burst, c } = both(emitter);
  const window = bedrockSpawnWindow(emitter);
  const activation = c['minecraft:emitter_lifetime_expression'].activation_expression as string;
  assert.equal(
    activation,
    `variable.emitter_age >= 0.5 && variable.emitter_age < ${Math.round((0.5 + window) * 1e6) / 1e6}`,
  );
  assert.deepEqual(range(c['minecraft:particle_lifetime_expression'].max_lifetime), [0.4, 0.9]);
  const births = burst.tracks.map((t) => t.birthTime);
  for (const track of burst.tracks) {
    assert.ok(track.birthTime >= 0.5 && track.birthTime <= 0.5 + window + 1e-9);
    const life = track.deathTime - track.birthTime;
    assert.ok(life >= 0.4 - 1e-9 && life <= 0.9 + 1e-9, `baked life ${life}`);
  }
  // Steady-rate emission is uniform over the window: the baked births share its mean.
  const mean = births.reduce((a, b) => a + b, 0) / births.length;
  within(mean, 0.5 + window / 2, 0.08, 'mean birth time');
  assert.equal(c['minecraft:emitter_rate_steady'].max_particles, burst.particleCount);
}

// 5. Loop pre-warm: births authored before t = 0 wrap into the loop phase, so an emitter whose
// whole window lies before 0 still emits on the previous iteration's tail.
{
  const emitter = emitterOf({ startTime: -0.6, endTime: 0.6, lifeMin: 0.2, lifeMax: 0.2 });
  const window = bedrockSpawnWindow(emitter);
  assert.ok(emitter.startTime + window < 0, 'fixture window lies wholly before the clip');
  const { burst, c } = both(emitter, 'loop');
  const activation = c['minecraft:emitter_lifetime_expression'].activation_expression as string;
  const activeAt = (age: number): boolean =>
    new Function(
      'mod',
      `return ${activation
        .replaceAll('math.mod(', 'mod(')
        .replaceAll('variable.emitter_age', String(age))};`,
    )((x: number, m: number) => ((x % m) + m) % m) as boolean;
  assert.ok(burst.tracks.length > 0);
  const center = emitter.startTime + window / 2;
  for (const track of burst.tracks) {
    const birth = track.birthTime + (center - track.birthTime) * 1e-3;
    assert.ok(activeAt(birth + 3), `baked birth ${track.birthTime} is outside ${activation}`);
    assert.ok(activeAt(birth + 6), `second loop misses birth ${track.birthTime}`);
  }
  assert.ok(!activeAt(1.5), `${activation} is active outside the birth phase`);
}

console.log('vfx unit parity tests passed');
