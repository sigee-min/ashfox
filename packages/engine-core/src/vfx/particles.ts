import { rdpCollectIndices } from '../animation/bakeDecimate';
import type { Quat } from '../animation/contract';
import {
  IDENTITY_QUAT,
  mulQuat,
  nlerpQuat,
  quatAngleDeg,
  quatBetweenVectors,
  quatFromAxisAngle,
} from '../animation/quat';
import { curlNoise3d } from '../math/noise';
import { createMulberry32 } from '../math/rng';
import { add3, cross3, dot3, length3, lerp3, normalize3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { VfxBakedBurst, VfxEmitterSpec, VfxPalette, VfxParticleTrack } from './contract';
import { resolveEmitterShape, type ResolvedEmitterShape } from './emitterShape';
import { isFragment } from './flipbook';
import { emissionStops, evalScalarLifeCurve, paletteRampStops } from './particleCurves';
import { vfxClipSpans, type VfxParticleClip } from './particleLife';
import { burstAtlas } from './textures';

const SIM_HZ = 120;
/** Gap between a hidden (zero-scale) key and the first/last live key; well above float32 ulp. */
const PAD_EPS = 1e-3;

interface SpawnState {
  readonly pos: Vec3;
  readonly vel: Vec3;
}

const randomUnitVec3 = (rng: () => number): Vec3 => {
  const z = rng() * 2 - 1;
  const theta = rng() * Math.PI * 2;
  const r = Math.sqrt(Math.max(0, 1 - z * z));
  return [r * Math.cos(theta), z, r * Math.sin(theta)];
};

const spawnCone = (p: ResolvedEmitterShape, speed: number, rng: () => number): SpawnState => {
  const radius = p.radius * Math.sqrt(rng());
  const phi = rng() * Math.PI * 2;
  const maxTilt = (p.angleDeg * Math.PI) / 180;
  const tilt = maxTilt * Math.sqrt(rng());
  const dir: Vec3 = [
    Math.sin(tilt) * Math.cos(phi),
    Math.cos(tilt),
    Math.sin(tilt) * Math.sin(phi),
  ];
  return {
    pos: [radius * Math.cos(phi), 0, radius * Math.sin(phi)],
    vel: scale3(dir, speed),
  };
};

const spawnRingOrArc = (
  p: ResolvedEmitterShape,
  speed: number,
  rng: () => number,
  isArc: boolean,
): SpawnState => {
  const r = p.innerRadius + (p.radius - p.innerRadius) * rng();
  const sweep = isArc ? (p.sweepDeg * Math.PI) / 180 : Math.PI * 2;
  const theta = (rng() - (isArc ? 0.5 : 0)) * sweep;
  const radial: Vec3 = [Math.cos(theta), 0.15 + rng() * 0.35, Math.sin(theta)];
  return {
    pos: [r * Math.cos(theta), 0, r * Math.sin(theta)],
    vel: scale3(normalize3(radial), speed),
  };
};

const sampleSpawn = (spec: VfxEmitterSpec, rng: () => number): SpawnState => {
  const speed = spec.speedMin + (spec.speedMax - spec.speedMin) * rng();
  const shape = resolveEmitterShape(spec.shape, spec.shapeParams);
  let raw: SpawnState;
  if (spec.shape === 'cone') raw = spawnCone(shape, speed, rng);
  else if (spec.shape === 'sphere') {
    const dir = randomUnitVec3(rng);
    const r = shape.radius * Math.cbrt(rng());
    raw = { pos: scale3(dir, r), vel: scale3(dir, speed) };
  } else if (spec.shape === 'ring') raw = spawnRingOrArc(shape, speed, rng, false);
  else if (spec.shape === 'arc') raw = spawnRingOrArc(shape, speed, rng, true);
  else if (spec.shape === 'box') {
    const sz = shape.size;
    raw = {
      pos: [(rng() - 0.5) * sz[0], (rng() - 0.5) * sz[1], (rng() - 0.5) * sz[2]],
      vel: scale3(randomUnitVec3(rng), speed),
    };
  } else {
    raw = { pos: [0, 0, 0], vel: scale3(randomUnitVec3(rng), speed) };
  }
  return { pos: add3(raw.pos, shape.offset), vel: raw.vel };
};

const stepVelocityForces = (
  pos: Vec3,
  vel: Vec3,
  spec: VfxEmitterSpec,
  dt: number,
  seed: number,
): Vec3 => {
  let vx = vel[0];
  let vy = vel[1] + spec.gravity * dt;
  let vz = vel[2];
  if (spec.turbulence) {
    const freq = spec.turbulence.freq;
    const curl = curlNoise3d(pos[0] * freq, pos[1] * freq, pos[2] * freq, seed);
    vx += curl[0] * spec.turbulence.amp * dt;
    vy += curl[1] * spec.turbulence.amp * dt;
    vz += curl[2] * spec.turbulence.amp * dt;
  }
  if (spec.vortex) {
    const offset = sub3(pos, spec.vortex.center);
    const axis = normalize3(spec.vortex.axis);
    const tangent = normalize3(cross3(axis, offset));
    const pull = spec.vortex.radialPull ?? 0;
    vx += (tangent[0] * spec.vortex.strength - offset[0] * pull) * dt;
    vy += (tangent[1] * spec.vortex.strength - offset[1] * pull) * dt;
    vz += (tangent[2] * spec.vortex.strength - offset[2] * pull) * dt;
  }
  const damp = Math.max(0, 1 - spec.drag * dt);
  return [vx * damp, vy * damp, vz * damp];
};

const stepParticleKinematics = (
  pos: Vec3,
  vel: Vec3,
  spec: VfxEmitterSpec,
  dt: number,
  seed: number,
): SpawnState => {
  let nextVel = stepVelocityForces(pos, vel, spec, dt, seed);
  let nextPos: Vec3 = [
    pos[0] + nextVel[0] * dt,
    pos[1] + nextVel[1] * dt,
    pos[2] + nextVel[2] * dt,
  ];
  if (spec.ground && nextPos[1] <= spec.ground.y && nextVel[1] < 0) {
    nextPos = [nextPos[0], spec.ground.y, nextPos[2]];
    nextVel = [
      nextVel[0] * spec.ground.friction,
      -nextVel[1] * spec.ground.bounce,
      nextVel[2] * spec.ground.friction,
    ];
  }
  return { pos: nextPos, vel: nextVel };
};

/** One simulated instant of a particle life; `u` is the fraction of the authored life. */
interface LifeSample {
  readonly spinTime: number;
  readonly t: number;
  readonly u: number;
  readonly pos: Vec3;
  readonly vel: Vec3;
}

interface SpawnHit {
  readonly index: number;
  readonly t: number;
  readonly pos: Vec3;
}

interface Keys<T> {
  readonly times: number[];
  readonly values: T[];
}

interface SegmentKeys {
  readonly pos: Keys<Vec3>;
  readonly rot: Keys<Quat>;
  readonly scl: Keys<Vec3>;
}

const buildScaleVec = (baseSize: number, speed: number, stretch: number): Vec3 => {
  const s = Math.max(0.001, baseSize);
  const longScale = s * (1 + Math.min(2.5, speed * stretch * 0.04));
  return [s, longScale, s];
};

/** Keep the authored timestep and the first sample at or beyond the visible endpoint. */
const simulateLife = (
  particleIndex: number,
  spec: VfxEmitterSpec,
  spawn: SpawnState,
  birthTime: number,
  life: number,
  endTime: number,
  children?: SpawnHit[],
): LifeSample[] => {
  const steps = Math.max(2, Math.ceil(life * SIM_HZ));
  const dt = life / steps;
  const samples: LifeSample[] = [];
  let { pos, vel } = spawn;
  let bounced = false;
  let rest: number | undefined;
  for (let s = 0; s <= steps; s += 1) {
    const u = s / steps;
    const t = birthTime + life * u;
    samples.push({ t, u, pos, vel, spinTime: rest ?? t });
    if (t >= endTime || s === steps) break;
    if (rest !== undefined) continue;
    const next = stepParticleKinematics(pos, vel, spec, dt, spec.seed + particleIndex * 17);
    pos = next.pos;
    vel = next.vel;
    if (spec.ground && pos[1] === spec.ground.y && vel[1] >= 0) {
      if (!bounced && spec.secondary?.trigger === 'collision')
        children?.push({ index: particleIndex, t: t + dt, pos });
      if (bounced || !spec.ground.bounce) {
        vel = [0, 0, 0];
        rest = t + dt;
      }
      bounced = true;
    }
  }
  return samples;
};

const simplifyTrack = <T>(
  times: readonly number[],
  values: readonly T[],
  tol: number,
  errorFn: (mid: T, a: T, b: T, frac: number) => number,
): Keys<T> => {
  if (times.length <= 2) return { times: [...times], values: [...values] };
  const keep = new Set<number>([0, times.length - 1]);
  rdpCollectIndices(
    0,
    times.length - 1,
    (index) => times[index]!,
    (lo, hi, index, frac) => errorFn(values[index]!, values[lo]!, values[hi]!, frac),
    tol,
    keep,
  );
  const outTimes: number[] = [];
  const outValues: T[] = [];
  for (let i = 0; i < times.length; i += 1) {
    if (keep.has(i)) {
      outTimes.push(times[i]!);
      outValues.push(values[i]!);
    }
  }
  return { times: outTimes, values: outValues };
};

const vec3LerpErrorSq = (mid: Vec3, a: Vec3, b: Vec3, frac: number): number => {
  const d = sub3(mid, lerp3(a, b, frac));
  return dot3(d, d);
};

/** The life sample exactly at absolute time `t` (linear between the neighbouring steps). */
const sampleAt = (samples: readonly LifeSample[], t: number): LifeSample => {
  const i = samples.findIndex((s) => s.t >= t);
  if (i < 0) return { ...samples[samples.length - 1]!, t };
  if (i === 0) return { ...samples[0]!, t };
  const a = samples[i - 1]!;
  const b = samples[i]!;
  const k = (t - a.t) / Math.max(1e-12, b.t - a.t);
  return {
    t,
    spinTime: Math.min(t, b.spinTime),
    u: a.u + (b.u - a.u) * k,
    pos: lerp3(a.pos, b.pos, k),
    vel: lerp3(a.vel, b.vel, k),
  };
};

/**
 * Keys for the part of the life in absolute `[from, to]`, placed on the clip at `[from, to] -
 * shift`. Size reads the authored life fraction, so a cut or wrapped life keeps its curve.
 */
const segmentKeys = (
  samples: readonly LifeSample[],
  spec: VfxEmitterSpec,
  spinVel: number,
  axis: Vec3 | undefined,
  from: number,
  to: number,
  shift: number,
): SegmentKeys => {
  const inside = samples.filter((s) => s.t > from + 1e-9 && s.t < to - 1e-9);
  const cut = [sampleAt(samples, from), ...inside, sampleAt(samples, to)];
  const birthTime = samples[0]!.t;
  const stretch = spec.velocityStretch ?? 0;
  const times = cut.map((s) => s.t - shift);
  // Use the same launch frame on either side of a wrapped life.
  const launch = quatBetweenVectors([0, 1, 0], samples[0]!.vel);
  const rot = axis
    ? cut.map((s) => mulQuat(quatFromAxisAngle(axis, spinVel * (s.spinTime - birthTime)), launch))
    : [];
  const scl = cut.map((s) =>
    buildScaleVec(evalScalarLifeCurve(spec.sizeOverLife, s.u), length3(s.vel), stretch),
  );
  return {
    pos: simplifyTrack(
      times,
      cut.map((s) => s.pos),
      0.015 * 0.015,
      vec3LerpErrorSq,
    ),
    rot: simplifyTrack(axis ? times : [], rot, 1.5, (mid, a, b, frac) =>
      quatAngleDeg(mid, nlerpQuat(a, b, frac)),
    ),
    scl: simplifyTrack(times, scl, 0.01 * 0.01, vec3LerpErrorSq),
  };
};

/** Append `part` after `out`, dropping trailing keys of `out` that would not precede it. */
const appendKeys = <T>(out: Keys<T>, part: Keys<T>): void => {
  while (out.times.length > 0 && out.times[out.times.length - 1]! >= part.times[0]! - 1e-6) {
    out.times.pop();
    out.values.pop();
  }
  out.times.push(...part.times);
  out.values.push(...part.values);
};

/** Position/rotation: concatenate the live parts and hold the edge values to the clip bounds. */
const holdKeys = <T>(parts: readonly Keys<T>[], fallback: T, duration: number): Keys<T> => {
  const out: Keys<T> = { times: [], values: [] };
  for (const part of parts) appendKeys(out, part);
  if (out.times.length === 0) return { times: [0, duration], values: [fallback, fallback] };
  if (Math.fround(out.times[0]!) > 0) {
    out.times.unshift(0);
    out.values.unshift(out.values[0]!);
  }
  if (Math.fround(duration) > Math.fround(out.times[out.times.length - 1]!)) {
    out.times.push(duration);
    out.values.push(out.values[out.values.length - 1]!);
  }
  return out;
};

/**
 * LINEAR scale keys that are zero outside the live parts. A `once` life cut by the clip end holds
 * its size until just before the end and vanishes at it; a looping life wrapped over the seam
 * keeps the same size at t = duration and t = 0.
 */
const scaleKeys = (
  parts: readonly Keys<Vec3>[],
  duration: number,
  cutAtEnd: boolean,
): Keys<Vec3> => {
  const zero: Vec3 = [0, 0, 0];
  const out: Keys<Vec3> = { times: [], values: [] };
  const pushZero = (t: number): void => {
    const last = out.times[out.times.length - 1];
    if (last !== undefined && t <= last + 1e-6) return;
    out.times.push(t);
    out.values.push(zero);
  };
  for (const part of parts) {
    const start = part.times[0]!;
    if (start > PAD_EPS) {
      pushZero(0);
      pushZero(start - PAD_EPS);
    }
    appendKeys(out, part);
    if (part.times[part.times.length - 1]! < duration - PAD_EPS)
      pushZero(part.times.at(-1)! + PAD_EPS);
  }
  if (out.times.length === 0) pushZero(0);
  if (out.times[out.times.length - 1]! < duration - PAD_EPS) pushZero(duration);
  if (cutAtEnd) {
    const last = out.values.length - 1;
    if (last > 0 && out.times[last - 1]! < duration - PAD_EPS) {
      out.times.splice(last, 0, duration - PAD_EPS);
      out.values.splice(last, 0, out.values[last]!);
    }
    out.values[out.values.length - 1] = zero;
  }
  return out;
};

/** Length of the emitter's birth window `at = start..end`; every backend reads this. */
export const emitterBirthWindow = (spec: Pick<VfxEmitterSpec, 'startTime' | 'endTime'>): number =>
  Math.max(0, spec.endTime - spec.startTime);

/**
 * The emitter birth schedule: `at = start..end` is the emission window, and particle `i` of
 * `count` is born in the i-th equal slice of it (jittered), so emission is continuous across the
 * whole window. A zero-length window is a single burst at `start`.
 */
const emitterBirthTime = (
  spec: Pick<VfxEmitterSpec, 'startTime' | 'endTime'>,
  particleIndex: number,
  count: number,
  jitter01: number,
): number =>
  spec.startTime + (emitterBirthWindow(spec) * (particleIndex + jitter01)) / Math.max(1, count);

interface ParticleSpan {
  readonly from: number;
  readonly to: number;
  readonly shift: number;
}

/** Resolve visible clip spans and the latest absolute time that simulation must reach. */
const resolveParticleClipWindow = (
  birthTime: number,
  deathTime: number,
  clip: VfxParticleClip,
): { readonly spans: readonly ParticleSpan[]; readonly endTime: number } => {
  const duration = clip.durationSeconds;
  const spans = vfxClipSpans(birthTime, deathTime, clip)
    .filter(([start, end]) => end - start > PAD_EPS)
    .map(([start, end]) => {
      const shift = start < birthTime ? duration : 0;
      return { from: start + shift, to: end + shift, shift };
    });
  const endTime = spans.reduce((last, span) => Math.max(last, span.to), birthTime);
  return { spans, endTime };
};

/**
 * Bake the visible spans of a particle. `deathTime` stays at the authored end of the life
 * even when `vfxClipSpans` clips or wraps the track.
 */
const simulateOneParticle = (
  particleIndex: number,
  count: number,
  spec: VfxEmitterSpec,
  clip: VfxParticleClip,
  rng: () => number,
  children?: SpawnHit[],
): VfxParticleTrack => {
  const duration = clip.durationSeconds;
  const birthTime = Math.min(duration, emitterBirthTime(spec, particleIndex, count, rng()));
  const life = spec.lifeMin + (spec.lifeMax - spec.lifeMin) * rng();
  const deathTime = birthTime + life;
  const spawn = sampleSpawn(spec, rng);
  const spinVel = ((spec.spinSpeedDeg ?? 0) * (rng() > 0.5 ? 1 : -1) * Math.PI) / 180;
  const { spans, endTime } = resolveParticleClipWindow(birthTime, deathTime, clip);
  const samples = simulateLife(particleIndex, spec, spawn, birthTime, life, endTime, children);
  if (spec.secondary?.trigger === 'death')
    children?.push({ index: particleIndex, t: deathTime, pos: samples.at(-1)!.pos });
  // An independent stream keeps the launch sequence identical across particle shapes.
  const axis = isFragment(spec.particle)
    ? randomUnitVec3(createMulberry32((spec.seed ^ Math.imul(particleIndex + 1, 0x9e3779b9)) >>> 0))
    : undefined;
  const parts = spans.map(({ from, to, shift }) =>
    segmentKeys(samples, spec, spinVel, axis, from, to, shift),
  );
  const cutAtEnd = clip.loop === 'once' && deathTime >= duration - PAD_EPS;
  const posTrack = holdKeys(
    parts.map((p) => p.pos),
    spawn.pos,
    duration,
  );
  const rotTrack = axis
    ? holdKeys(
        parts.map((p) => p.rot),
        IDENTITY_QUAT,
        duration,
      )
    : null;
  const sclTrack = scaleKeys(
    parts.map((p) => p.scl),
    duration,
    cutAtEnd,
  );
  return Object.freeze({
    particleIndex,
    spinVelocity: axis ? 0 : spinVel,
    birthTime,
    deathTime,
    position: Object.freeze({
      times: posTrack.times,
      values: posTrack.values,
      interpolation: 'LINEAR' as const,
    }),
    rotation:
      rotTrack &&
      Object.freeze({
        times: rotTrack.times,
        values: rotTrack.values,
        interpolation: 'LINEAR' as const,
      }),
    scale: Object.freeze({
      times: sclTrack.times,
      values: sclTrack.values,
      interpolation: 'LINEAR' as const,
    }),
  });
};

const computeBurstBounds = (tracks: readonly VfxParticleTrack[]): { min: Vec3; max: Vec3 } => {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const track of tracks) {
    const radius = track.scale.values.reduce((r, s) => Math.max(r, Math.hypot(...s)), 0);
    for (const p of track.position.values) {
      minX = Math.min(minX, p[0] - radius);
      minY = Math.min(minY, p[1] - radius);
      minZ = Math.min(minZ, p[2] - radius);
      maxX = Math.max(maxX, p[0] + radius);
      maxY = Math.max(maxY, p[1] + radius);
      maxZ = Math.max(maxZ, p[2] + radius);
    }
  }
  return {
    min: Number.isFinite(minX) ? [minX, minY, minZ] : [0, 0, 0],
    max: Number.isFinite(maxX) ? [maxX, maxY, maxZ] : [0, 0, 0],
  };
};

/** Parent count before secondary contacts are known. */
export const bakedParticleCount = (spec: Pick<VfxEmitterSpec, 'count'>): number =>
  Math.max(1, Math.round(spec.count));

/**
 * Simulate and bake a seeded deterministic 120Hz 3D `voxel_burst` particle emitter
 * into an OKLCH palette + RDP-compressed transform tracks.
 */
export const simulateVoxelBurst = (
  spec: VfxEmitterSpec,
  palette: VfxPalette,
  clip: VfxParticleClip,
): VfxBakedBurst => {
  const rng = createMulberry32(spec.seed >>> 0 || 1);
  const count = bakedParticleCount(spec);
  const tracks: VfxParticleTrack[] = [];
  const children: SpawnHit[] = [];
  for (let i = 0; i < count; i++)
    tracks.push(simulateOneParticle(i, count, spec, clip, rng, children));
  if (spec.secondary)
    for (const hit of children) {
      if (hit.t >= clip.durationSeconds - PAD_EPS) continue;
      const seed = (spec.seed ^ Math.imul(hit.index + 1, 0x85ebca6b)) >>> 0;
      const child: VfxEmitterSpec = {
        ...spec,
        seed,
        startTime: hit.t,
        endTime: hit.t,
        shape: 'cone',
        shapeParams: { offset: hit.pos, radius: 0, angleDeg: 72 },
        lifeMin: spec.lifeMin * 0.5,
        lifeMax: spec.lifeMax * 0.5,
        sizeOverLife: spec.sizeOverLife.map((s) => ({ ...s, value: s.value * 0.5 })),
      };
      const stream = createMulberry32(seed);
      for (let j = 0; j < spec.secondary.count; j++)
        tracks.push(simulateOneParticle(tracks.length, spec.secondary.count, child, clip, stream));
    }
  const rampColors = paletteRampStops(palette, spec.colorOverLife).map((stop) => stop.hex);
  const bounds = computeBurstBounds(tracks);
  return Object.freeze({
    id: spec.id,
    particleShape: spec.particle,
    atlas: burstAtlas(spec, palette),
    emission: emissionStops(spec),
    blendMode: spec.blendMode,
    paletteColors: Object.freeze(rampColors),
    particleCount: tracks.length,
    drawCalls: 1,
    tracks: Object.freeze(tracks),
    boundsMin: bounds.min,
    boundsMax: bounds.max,
  });
};
