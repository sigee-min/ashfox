import { clamp01 } from '@ashfox/internal-contracts';
import { hash3d } from '../../../math/noise';
import { normalize3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import { CARDINALS } from '../spatial';

type Canopy = (x: number, y: number, z: number) => { readonly depth: number } | undefined;

// Sample the same eight incident cells at a shared lattice corner, regardless of
// the brick or species that supplied the vertex.
export function crownNormal(canopy: Canopy, x: number, y: number, z: number) {
  let nx = 0,
    ny = 1.65,
    nz = 0;
  for (let i = 0; i < 8; i++) {
    const dx = i & 1,
      dy = (i >> 1) & 1,
      dz = i >> 2;
    const leaf = canopy(x - dx, y - dy, z - dz);
    if (!leaf) continue;
    const weight = 1 + leaf.depth;
    nx += (2 * dx - 1) * weight;
    ny += (2 * dy - 1) * weight;
    nz += (2 * dz - 1) * weight;
  }
  return normalize3([nx, ny, nz], 1e-6, [0, 1, 0]);
}

// Interpolate the crown field at the projected point, independent of card orientation.
function sprayNormal(corners: readonly Vec3[], dx: number, dy: number, dz: number) {
  const x = clamp01(dx + 0.5),
    y = clamp01(dy + 0.5),
    z = clamp01(dz + 0.5);
  let nx = 0,
    ny = 0,
    nz = 0;
  for (let i = 0; i < 8; i++) {
    const w = (i & 1 ? x : 1 - x) * (i & 2 ? y : 1 - y) * (i & 4 ? z : 1 - z);
    const n = corners[i]!;
    nx += w * n[0];
    ny += w * n[1];
    nz += w * n[2];
  }
  return normalize3([nx, ny, nz], 1e-6, [0, 1, 0]);
}

// Linear light at the stem and the additional light at the tip.
export const SHADE_LIGHT = [0.014, 0.018] as const;
const SIDE_LIGHT = [0.054, 0.15] as const;
const EXPOSED_LIGHT = [0.24, 0.71] as const;

function sprigDimensions(rand: (i: number) => number) {
  const tilt = rand(4) < 0.5 ? -1 : 1;
  return {
    length: 0.75 + rand(6) * 0.05,
    tilt,
    topPitch: 0.34 + rand(2) * 0.16,
    topRoll: tilt * (0.32 + rand(5) * 0.37),
  };
}

function corePose(
  openRing: boolean,
  up: number,
  start: number,
  inner: number,
  k: number,
  rand: (i: number) => number,
) {
  const { length, tilt, topPitch, topRoll } = sprigDimensions(rand);
  // At a joined crown, fill each exposed horizontal face with its own fan.
  if (!openRing) {
    const sign = up && inner < 4 ? 1 : -1;
    return {
      angle: start + inner * 1.57 + rand(1) * 0.45,
      radius: -0.16 + rand(7) * 0.12,
      root: sign * (0.41 + rand(8) * 0.075),
      pitch: sign * (0.5 + rand(2) * 0.12),
      roll: tilt * (0.68 + rand(5) * 0.51),
      offset: 0.19,
      length,
      light: EXPOSED_LIGHT,
    };
  }
  const angle = start + k * 2.4;
  const base = { angle, radius: -0.14, offset: 0.075 };
  // A second, lower fan bridges the gap beneath the top.
  if (inner >= 6)
    return {
      angle: start + (inner - 6) * Math.PI * 0.5 + 0.32,
      pitch: 0.29 + rand(2) * 0.08,
      roll: tilt * 0.77,
      root: 0.13,
      radius: -0.07,
      offset: -0.18,
      length,
      light: EXPOSED_LIGHT,
    };
  if (inner >= 4 && up)
    return {
      ...base,
      pitch: topPitch,
      roll: topRoll,
      root: 0.29,
      length: 0.61,
      light: EXPOSED_LIGHT,
    };
  const sign = k % 2 ? 1 : -1;
  return { ...base, pitch: sign * 1.22, roll: 0, root: -sign * 0.35, length, light: SHADE_LIGHT };
}

// The outer shoots share a folded mesh. A ring of drooping twigs covers
// the foreshortened stems seen when looking down the radial shoots.
function sprigPose(
  sides: typeof CARDINALS,
  mask: number,
  start: number,
  k: number,
  radialCount: number,
  rand: (i: number) => number,
) {
  const openRing = sides.length === 4;
  const index = k - radialCount;
  const inner = index - 2 * sides.length;
  const up = mask & CUBE_FACE_FRAMES.up.bit;
  if (inner >= 0) return corePose(openRing, up, start, inner, k, rand);
  const { length, tilt, topPitch, topRoll } = sprigDimensions(rand);
  const slot = index >= 0 ? index : k;
  const side = sides.length ? sides[slot % sides.length] : undefined;
  const [nx, , nz] = side ? CUBE_FACE_FRAMES[side].normal : [0, 0, 0];
  const facing = Math.atan2(nz, nx);
  const sideLight = openRing ? SIDE_LIGHT : EXPOSED_LIGHT;
  if (index >= 0) {
    const sign = index < sides.length ? -1 : 1;
    const [radius, root, offset] = openRing
      ? ([0.18, 0.19, 0.055] as const)
      : ([0.33, 0.24, 0.21] as const);
    return {
      angle: facing + sign * (0.18 + rand(1) * 0.22),
      pitch: -0.86 - rand(2) * 0.29,
      roll: (rand(4) - 0.5) * 0.55,
      radius: radius + rand(7) * 0.08,
      root: root + rand(8) * 0.15,
      offset: sign * offset,
      length,
      light: sideLight,
    };
  }
  const down = mask & CUBE_FACE_FRAMES.down.bit;
  const tier = side ? (k % 3) - 1 : up && !(k && down) ? 1 : -1;
  const direction =
    !side || openRing
      ? start + (Math.floor(k / 3) / 6 + (k % 3) * 0.12) * 2 * Math.PI
      : facing + (rand(0) - 0.5) * 1.53;
  return {
    angle: direction + (rand(1) - 0.5) * 0.32,
    pitch: tier === 1 ? topPitch : tier * (0.3 + rand(2) * 0.09) + (rand(3) - 0.5) * 0.14,
    roll: tier === 1 ? topRoll : tilt * (0.83 + rand(5) * 0.52),
    root: tier * (openRing ? 0.21 : 0.38) + (rand(8) - 0.5) * 0.08,
    radius: (openRing ? -0.11 : 0.035) + rand(7) * 0.08,
    offset: 0.25,
    length,
    light: tier === 1 ? EXPOSED_LIGHT : sideLight,
  };
}

export function emitCrownSprigs(
  [x, y, z]: Vec3,
  originY: number,
  canopy: Canopy,
  solid: number,
  mask: number,
  write: (dx: number, dy: number, dz: number, n: Vec3, u: number, v: number, light: number) => void,
  finishWing: () => void,
) {
  const random = (slot: number) => hash3d(x, y + originY, z, slot);
  const sides = CARDINALS.filter((dir) => mask & CUBE_FACE_FRAMES[dir].bit);
  const radialCount = (sides.length === 4 ? 2 : 1) + sides.length * 4;
  const outer = radialCount + 2 * sides.length;
  const up = mask & CUBE_FACE_FRAMES.up.bit;
  const down = mask & CUBE_FACE_FRAMES.down.bit;
  const count = outer + (sides.length === 4 ? (up ? 10 : 6) : (up ? 4 : 0) + (down ? 4 : 0));
  const corners = Array.from({ length: 8 }, (_, i) =>
    crownNormal(canopy, x + (i & 1), y + ((i >> 1) & 1), z + (i >> 2)),
  );
  const start = random(1) * 2 * Math.PI;
  const reach = (dir: keyof typeof CUBE_FACE_FRAMES) =>
    solid & CUBE_FACE_FRAMES[dir].bit ? 0.47 : 0.86;
  for (let k = 0; k < count; k++) {
    const rand = (i: number) => random(10 * k + i + 2);
    const { angle, pitch, roll, length, radius, root, offset, light } = sprigPose(
      sides,
      mask,
      start,
      k,
      radialCount,
      rand,
    );
    const width = sides.length === 4 ? 0.24 + rand(9) * 0.01 : 0.35 + rand(9) * 0.07;
    const c = Math.cos(angle),
      s = Math.sin(angle);
    function vertex(r: number, lateral: number, dy: number, u: number, v: number, light: number) {
      const dx = Math.max(-reach('west'), Math.min(reach('east'), r * c - lateral * s));
      const dz = Math.max(-reach('north'), Math.min(reach('south'), r * s + lateral * c));
      dy = Math.max(-reach('down'), Math.min(reach('up'), dy));
      write(dx, dy, dz, sprayNormal(corners, dx, dy, dz), u, v, light);
    }
    const tint = light === SHADE_LIGHT ? 1 : 0.83 + 0.17 * rand(0);
    // Structure profiles consume consecutive quads. Keep each wing contiguous.
    for (const wing of [-1, 0]) {
      for (const [u, t] of [
        [wing, 0],
        [wing + 1, 0],
        [wing + 1, 1],
        [wing, 1],
      ] as const) {
        const twist = roll + u * 0.29;
        const lateral = offset + u * width * Math.cos(twist);
        const rise = u * width * Math.sin(twist);
        const r = radius + t * length * Math.cos(pitch) - rise * Math.sin(pitch);
        vertex(
          r,
          lateral,
          root + t * length * Math.sin(pitch) + rise * Math.cos(pitch),
          (1 + u) / 2,
          1 - t,
          (light[0] + light[1] * t) * tint,
        );
      }
      finishWing();
    }
  }
}
