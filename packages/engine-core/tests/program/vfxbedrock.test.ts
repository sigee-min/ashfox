import assert from 'node:assert/strict';
import { lowerBedrockParticles } from '../../src/vfx/bedrock';
import { bedrockSpawnWindow, lifeCurveMolang } from '../../src/vfx/particleTiming';
import { compileVfxRecipe } from '../../src/vfx/compile';
import {
  VFX_UNIT_SCALE,
  type VfxCurveEasing,
  type VfxEmitterShapeParams,
  type VfxEmitterSpec,
  type VfxRecipe,
} from '../../src/vfx/contract';
import { evalScalarLifeCurve } from '../../src/vfx/particleCurves';
import { bakedParticleCount } from '../../src/vfx/particles';
import { compileShowcaseVfxRecipesCached } from '../support/showcasecache';

// Bedrock lowering parity: the `.particle.json` export reads the same recipe the baked GLB,
// flipbook and preview read, so its curves and timing must agree with the simulation.

/**
 * Coverage of every authored emitter field. `lowered`: expressed in the spec; `loss`:
 * reported through `losses` when authored; `runtime`: sampling determinism, which Bedrock's
 * runtime RNG owns by design. Shape parameters are classified one by one; shapes lower through
 * Molang over the per-particle randoms, so each draw mirrors `sampleSpawn`. The mapped type
 * makes a new emitter field or shape parameter a type error here until it is classified.
 */
const BEDROCK_EMITTER_FIELDS: {
  readonly [K in keyof VfxEmitterSpec]-?: K extends 'shapeParams'
    ? Readonly<Record<keyof VfxEmitterShapeParams, 'lowered'>>
    : 'lowered' | 'loss' | 'runtime';
} = Object.freeze({
  id: 'lowered',
  startTime: 'lowered',
  endTime: 'lowered',
  seed: 'runtime',
  count: 'lowered',
  shape: 'lowered',
  shapeParams: Object.freeze({
    angleDeg: 'lowered',
    radius: 'lowered',
    innerRadius: 'lowered',
    size: 'lowered',
    sweepDeg: 'lowered',
    offset: 'lowered',
  } as const),
  particle: 'lowered',
  speedMin: 'lowered',
  speedMax: 'lowered',
  lifeMin: 'lowered',
  lifeMax: 'lowered',
  gravity: 'lowered',
  drag: 'lowered',
  turbulence: 'loss',
  vortex: 'loss',
  ground: 'loss',
  sizeOverLife: 'lowered',
  colorOverLife: 'lowered',
  velocityStretch: 'loss',
  spinSpeedDeg: 'lowered',
  blendMode: 'lowered',
});

/** Evaluate the Molang subset the lowering emits, at normalized particle age `t`. */
const evalMolang = (expr: string | number, t: number): number => {
  if (typeof expr === 'number') return expr;
  const js = expr
    .replaceAll('(variable.particle_age / variable.particle_lifetime)', 't')
    .replaceAll('math.clamp', 'clamp')
    .replaceAll('math.pow', 'Math.pow');
  assert.ok(!/(math|variable|query)\./.test(js), `unexpected Molang in ${js}`);
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
  return new Function('t', 'clamp', `return ${js};`)(t, clamp) as number;
};

const presets = Object.entries(compileShowcaseVfxRecipesCached()) as [string, VfxRecipe][];
assert.ok(presets.some(([, r]) => r.emitters.length > 0));

for (const [name, recipe] of presets) {
  const pack = lowerBedrockParticles(recipe);
  assert.equal(pack.particles.length, recipe.emitters.length, name);
  assert.deepEqual(pack, lowerBedrockParticles(recipe), `${name} lowering is deterministic`);

  // 1. Every referenced texture ships in the same pack fragment as a PNG.
  const shipped = new Map(pack.textures.map((t) => [t.path, t.png]));
  for (const { spec } of pack.particles) {
    const ref = spec.particle_effect.description.basic_render_parameters.texture;
    const png = shipped.get(`${ref}.png`);
    assert.ok(png, `${name}: ${ref} is referenced but not emitted`);
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }

  const compiled = compileVfxRecipe(recipe);
  recipe.emitters.forEach((emitter: VfxEmitterSpec, idx) => {
    const c = pack.particles[idx]!.spec.particle_effect.components as Record<string, any>;

    // 2. Size over life mirrors evalScalarLifeCurve (half-extent in blocks).
    const size = c['minecraft:particle_appearance_billboard'].size[0];
    for (let i = 0; i <= 20; i += 1) {
      const t = i / 20;
      const expected = evalScalarLifeCurve(emitter.sizeOverLife, t) * VFX_UNIT_SCALE * 0.5;
      assert.ok(
        Math.abs(evalMolang(size, t) - expected) < 1e-3,
        `${name}/${emitter.id} size at t=${t}`,
      );
    }

    // 3. Emission window covers every baked particle birth and starts at the authored time.
    const window = bedrockSpawnWindow(emitter);
    const burst = compiled.particleBursts.find((b) => b.id === emitter.id);
    for (const track of burst?.tracks ?? []) {
      assert.ok(track.birthTime >= emitter.startTime - 1e-6, `${name}/${emitter.id} birth`);
      assert.ok(track.birthTime <= emitter.startTime + window + 1e-6, `${name}/${emitter.id}`);
    }
    const activation = c['minecraft:emitter_lifetime_expression'].activation_expression;
    const d = recipe.durationSeconds;
    const phase = recipe.loop === 'loop' ? ((emitter.startTime % d) + d) % d : emitter.startTime;
    assert.ok(
      activation === 1 || String(activation).includes(`>= ${Math.round(phase * 1e6) / 1e6}`),
      String(activation),
    );
    assert.ok(!('minecraft:emitter_rate_instant' in c));

    // 4. Particle count is the baked count, never the raw authored value.
    assert.equal(c['minecraft:emitter_rate_steady'].max_particles, burst?.particleCount);

    // 5. Authored behaviour Bedrock cannot express is reported, not dropped.
    for (const [field, mode] of Object.entries(BEDROCK_EMITTER_FIELDS)) {
      if (mode !== 'loss') continue;
      const value = emitter[field as keyof VfxEmitterSpec];
      if (value === undefined || value === 0) continue;
      assert.ok(
        pack.losses.some((l) => l.subject === `emitter ${emitter.id}` && l.feature === field),
        `${name}/${emitter.id} authored ${field} without a reported loss`,
      );
    }
    if (emitter.spinSpeedDeg) assert.ok(c['minecraft:particle_initial_spin']);
  });
  for (const element of recipe.elements) {
    assert.ok(pack.losses.some((l) => l.subject === `element ${element.id}`));
  }
}

// 6. Curve easing segments translate exactly.
const eased = [
  { t: 0, value: 0.5 },
  { t: 0.55, value: 3.4, easing: 'ease_out' as const },
  { t: 0.7, value: 1.6, easing: 'ease_in_out' as const },
  { t: 0.8, value: 1, easing: 'snap' as const },
  { t: 0.9, value: 0.6, easing: 'linear' as const },
  { t: 1, value: 0, easing: 'ease_in' as const },
];
const covered = new Set(eased.map((s) => s.easing ?? 'linear'));
const everyEasing: Record<VfxCurveEasing, true> = {
  linear: true,
  ease_out: true,
  ease_in: true,
  ease_in_out: true,
  snap: true,
};
for (const easing of Object.keys(everyEasing)) {
  assert.ok(covered.has(easing as VfxCurveEasing), `eased fixture misses ${easing}`);
}
for (let i = 0; i <= 40; i += 1) {
  const t = i / 40;
  assert.ok(Math.abs(evalMolang(lifeCurveMolang(eased), t) - evalScalarLifeCurve(eased, t)) < 1e-3);
}

// 7. Shapes lower exactly: offset/direction Molang over the per-particle randoms reproduces
// the simulation's spawn formulas, including ring band, lift, arc sweep and wide cones.
const evalShape = (expr: string | number, r: readonly [number, number, number]): number => {
  if (typeof expr === 'number') return expr;
  const js = expr
    .replaceAll('variable.particle_random_1', String(r[0]))
    .replaceAll('variable.particle_random_2', String(r[1]))
    .replaceAll('variable.particle_random_3', String(r[2]))
    .replaceAll('math.cos(', 'cosd(')
    .replaceAll('math.sin(', 'sind(')
    .replaceAll('math.', 'Math.');
  assert.ok(!/(variable|query)\./.test(js), `unexpected Molang in ${js}`);
  const cosd = (d: number): number => Math.cos((d * Math.PI) / 180);
  const sind = (d: number): number => Math.sin((d * Math.PI) / 180);
  return new Function('cosd', 'sind', `return ${js};`)(cosd, sind) as number;
};
const base = presets.find(([, r]) => r.emitters.length > 0)![1];

// Repeated normalized IDs skip suffixes reserved by authored emitter IDs.
{
  const recipe = {
    ...base,
    name: 'spark_probe',
    emitters: ['sparks', 'Sparks', 'SPARKS', 'sparks_2'].map((id, seed) => ({
      ...base.emitters[0]!,
      id,
      seed,
    })),
  };
  const names = ['sparks', 'sparks_3', 'sparks_4', 'sparks_2'];
  for (let run = 0; run < 2; run += 1) {
    const { particles } = lowerBedrockParticles(recipe);
    assert.deepEqual(
      particles.map(({ path }) => path),
      names.map((name) => `particles/spark_probe_${name}.particle.json`),
    );
    assert.deepEqual(
      particles.map(({ spec }) => spec.particle_effect.description.identifier),
      names.map((name) => `ashfox:spark_probe_${name}`),
    );
  }
}

const withShape = (patch: Partial<VfxEmitterSpec>): Record<string, any> => {
  const emitter = { ...base.emitters[0]!, ...patch } as VfxEmitterSpec;
  const pack = lowerBedrockParticles({ ...base, elements: [], emitters: [emitter] });
  assert.equal(pack.losses.filter((l) => l.feature.startsWith('shape')).length, 0);
  const components = pack.particles[0]!.spec.particle_effect.components as Record<string, any>;
  return components['minecraft:emitter_shape_custom'];
};
const near = (a: number, b: number, what: string): void =>
  assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);
const samples: [number, number, number][] = [
  [0, 0, 0],
  [1, 0.25, 1],
  [0.3, 0.7, 0.5],
];
for (const isArc of [false, true]) {
  const shape = withShape({
    shape: isArc ? 'arc' : 'ring',
    shapeParams: { radius: 10, innerRadius: 4, sweepDeg: 90, offset: [0, 2, 0] },
  });
  for (const r of samples) {
    const theta = ((isArc ? r[1] - 0.5 : r[1]) * (isArc ? 90 : 360) * Math.PI) / 180;
    const rad = (4 + 6 * r[0]) * VFX_UNIT_SCALE;
    const lift = 0.15 + 0.35 * r[2];
    const n = Math.hypot(1, lift);
    const pos = shape.offset.map((e: string) => evalShape(e, r));
    const dir = shape.direction.map((e: string) => evalShape(e, r));
    near(pos[0], rad * Math.cos(theta), 'ring x');
    near(pos[1], 2 * VFX_UNIT_SCALE, 'ring y');
    near(pos[2], rad * Math.sin(theta), 'ring z');
    near(dir[0], Math.cos(theta) / n, 'ring dx');
    near(dir[1], lift / n, 'ring dy');
    near(dir[2], Math.sin(theta) / n, 'ring dz');
  }
}
const cone = withShape({ shape: 'cone', shapeParams: { radius: 3, angleDeg: 120 } });
for (const r of samples) {
  const tilt = (120 * Math.sqrt(r[2]) * Math.PI) / 180;
  const dir = cone.direction.map((e: string) => evalShape(e, r));
  near(Math.acos(dir[1]), tilt, 'cone tilt is not clamped');
  near(Math.hypot(dir[0], dir[1], dir[2]), 1, 'cone direction is unit');
  const pos = cone.offset.map((e: string) => evalShape(e, r));
  near(Math.hypot(pos[0], pos[2]), 3 * VFX_UNIT_SCALE * Math.sqrt(r[0]), 'cone radius');
}

// 8. Authored counts outside the baked range lower to the baked count.
for (const count of [0, 0.4, 200, 7.6]) {
  const emitter = { ...base.emitters[0]!, count } as VfxEmitterSpec;
  const pack = lowerBedrockParticles({ ...base, emitters: [emitter] });
  const rate = (pack.particles[0]!.spec.particle_effect.components as Record<string, any>)[
    'minecraft:emitter_rate_steady'
  ];
  assert.equal(rate.max_particles, bakedParticleCount(emitter));
  assert.ok(Number.isInteger(rate.max_particles) && rate.max_particles >= 1);
}

// 9. Bedrock/glTF unit scale, speed, gravity, timing window and loop phase parity.
{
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
    return {
      burst: compileVfxRecipe(recipe).particleBursts[0]!,
      c: lowerBedrockParticles(recipe).particles[0]!.spec.particle_effect.components as Record<
        string,
        any
      >,
    };
  };
  const blocks = (v: readonly number[]) => v.map((x) => x * VFX_UNIT_SCALE);
  const range = (expr: string): [number, number] => {
    const m = /^math\.random\(([-\d.e]+), ([-\d.e]+)\)$/.exec(expr);
    assert.ok(m, expr);
    return [Number(m[1]), Number(m[2])];
  };
  const within = (a: number, b: number, rel: number) =>
    assert.ok(Math.abs(a - b) <= Math.abs(b) * rel + 1e-6);

  const s = both(emitterOf({ shape: 'sphere', shapeParams: { radius: 24 } }));
  const edge = Math.hypot(
    ...s.c['minecraft:emitter_shape_custom'].offset.map((e: string) => evalShape(e, [0.5, 0, 1])),
  );
  within(edge, 24 * VFX_UNIT_SCALE, 1e-6);
  const reachS = Math.max(...blocks(s.burst.boundsMax), ...blocks(s.burst.boundsMin).map(Math.abs));
  assert.ok(reachS <= edge + 1e-6 && reachS >= edge * 0.8);

  const sp = both(emitterOf({ speedMin: 32, speedMax: 32 }));
  assert.deepEqual(
    [
      ...range(sp.c['minecraft:particle_initial_speed']),
      ...range(sp.c['minecraft:particle_lifetime_expression'].max_lifetime),
    ],
    [2, 2, 1, 1],
  );
  const maxReach = Math.max(
    ...sp.burst.tracks.flatMap((t) => t.position.values.map((p) => Math.hypot(...blocks(p)))),
  );
  within(maxReach, 2, 0.02);

  const g = both(emitterOf({ gravity: -40 }));
  const accel = g.c['minecraft:particle_motion_dynamic'].linear_acceleration as number[];
  assert.deepEqual(accel, [0, -40 * VFX_UNIT_SCALE, 0]);
  within(blocks(g.burst.boundsMin)[1]!, 0.5 * accel[1]!, 0.02);

  const timed = emitterOf({ startTime: 0.5, endTime: 2.5, lifeMin: 0.4, lifeMax: 0.9 });
  const t = both(timed);
  const win = bedrockSpawnWindow(timed);
  assert.equal(
    t.c['minecraft:emitter_lifetime_expression'].activation_expression,
    `variable.emitter_age >= 0.5 && variable.emitter_age < ${Math.round((0.5 + win) * 1e6) / 1e6}`,
  );
  assert.deepEqual(range(t.c['minecraft:particle_lifetime_expression'].max_lifetime), [0.4, 0.9]);
  const births = t.burst.tracks.map((tr) => tr.birthTime);
  for (const tr of t.burst.tracks) {
    assert.ok(tr.birthTime >= 0.5 && tr.birthTime <= 0.5 + win + 1e-9);
    const life = tr.deathTime - tr.birthTime;
    assert.ok(life >= 0.4 - 1e-9 && life <= 0.9 + 1e-9);
  }
  within(births.reduce((a, b) => a + b, 0) / births.length, 0.5 + win / 2, 0.08);
  assert.equal(t.c['minecraft:emitter_rate_steady'].max_particles, t.burst.particleCount);

  const looped = emitterOf({ startTime: 1, endTime: 2, lifeMin: 0.2, lifeMax: 0.2 });
  const lp = both(looped, 'loop');
  const act = lp.c['minecraft:emitter_lifetime_expression'].activation_expression as string;
  const activeAt = (age: number): boolean =>
    new Function(
      'mod',
      `return ${act.replaceAll('math.mod(', 'mod(').replaceAll('variable.emitter_age', String(age))};`,
    )((x: number, m: number) => ((x % m) + m) % m) as boolean;
  assert.ok(lp.burst.tracks.length > 0);
  const center = looped.startTime + bedrockSpawnWindow(looped) / 2;
  for (const tr of lp.burst.tracks) {
    const birth = tr.birthTime + (center - tr.birthTime) * 1e-3;
    assert.ok(activeAt(birth) && activeAt(birth + 3));
  }
  assert.ok(!activeAt(0.5) && !activeAt(2.5));
}
