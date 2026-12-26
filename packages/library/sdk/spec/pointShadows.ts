/** Engine-neutral point-shadow cube order: +X, -X, +Y, -Y, +Z, -Z. */
export const POINT_SHADOW_FACE_COUNT = 6;
export const POINT_SHADOW_MAP_SIZE = 256;
export const POINT_SHADOW_MAX_AGE = 4;
export const POINT_SHADOW_FADE_FRAMES = 4;
export const POINT_SHADOW_NEAR_M = 0.1;
const POINT_SHADOW_ALL_FACES = (1 << POINT_SHADOW_FACE_COUNT) - 1;

type PointShadowVec = readonly [number, number, number];
export interface PointShadowBounds {
  readonly min: PointShadowVec;
  readonly max: PointShadowVec;
}
export interface PointShadowLight {
  readonly position: PointShadowVec;
  readonly radius: number;
}

/**
 * Exact AABB intersection with each 90-degree face pyramid, clipped to the light sphere.
 * In face coordinates, t >= |u|, |v|. The closest feasible point to the light uses the
 * closest u/v in their respective intervals and the smallest feasible nonnegative t.
 * Consequently this test also rejects boxes touching a face only beyond the light radius.
 */
export function pointShadowFaceMask(light: PointShadowLight, bounds: PointShadowBounds): number {
  const min = bounds.min.map((v, i) => v - light.position[i]!);
  const max = bounds.max.map((v, i) => v - light.position[i]!);
  const closest = min.map((v, i) => Math.max(v, -max[i]!, 0));
  let mask = 0;
  for (let axis = 0; axis < 3; axis++) {
    const u = closest[(axis + 1) % 3]!;
    const v = closest[(axis + 2) % 3]!;
    const cross = Math.max(u, v);
    for (let sign = 0; sign < 2; sign++) {
      const depth = Math.max(POINT_SHADOW_NEAR_M, cross, sign ? -max[axis]! : min[axis]!);
      const far = sign ? -min[axis]! : max[axis]!;
      if (depth <= far && depth * depth + u * u + v * v <= light.radius ** 2)
        mask |= 1 << (axis * 2 + sign);
    }
  }
  return mask;
}

/** Movement/LOD deltas use both footprints: occluders can disappear as well as appear. */
export function pointShadowChangeMask(
  light: PointShadowLight,
  previous: PointShadowBounds | undefined,
  next: PointShadowBounds | undefined,
): number {
  return (
    (previous ? pointShadowFaceMask(light, previous) : 0) |
    (next ? pointShadowFaceMask(light, next) : 0)
  );
}

export type PointShadowDirtyKind = 'static' | 'dynamic';

export interface PointShadowFaceJob {
  readonly light: number;
  readonly face: number;
  readonly dirtySince: number;
  readonly staticDirty: boolean;
}

interface DirtyCube {
  readonly light: PointShadowLight;
  readonly since: number[];
  dirtyMask: number;
  staticDirtyMask: number;
  missingMask: number;
  readyFrame: number | undefined;
}

function samePointShadowLight(a: PointShadowLight, b: PointShadowLight): boolean {
  return a.radius === b.radius && a.position.every((v, i) => v === b.position[i]);
}

/** Pure scheduler: logical frame numbers and caster bounds are its only inputs. */
export function createPointShadowSchedule() {
  const cubes = new Map<number, DirtyCube>();
  return {
    /** True if the adapter must discard the previous cube (activation or changed light). */
    activate(id: number, light: PointShadowLight, frame: number): boolean {
      const prev = cubes.get(id);
      if (prev && samePointShadowLight(prev.light, light)) return false;
      cubes.set(id, {
        light,
        since: Array.from({ length: POINT_SHADOW_FACE_COUNT }, () => frame),
        dirtyMask: POINT_SHADOW_ALL_FACES,
        staticDirtyMask: POINT_SHADOW_ALL_FACES,
        missingMask: POINT_SHADOW_ALL_FACES,
        readyFrame: undefined,
      });
      return true;
    },
    deactivate(id: number): void {
      cubes.delete(id);
    },
    invalidate(
      previous: PointShadowBounds | undefined,
      next: PointShadowBounds | undefined,
      frame: number,
      kind: PointShadowDirtyKind = 'static',
    ): void {
      for (const cube of cubes.values()) {
        const hit = pointShadowChangeMask(cube.light, previous, next);
        if (!hit) continue;
        const added = hit & ~cube.dirtyMask;
        for (let face = 0; face < POINT_SHADOW_FACE_COUNT; face++) {
          if (added & (1 << face)) cube.since[face] = frame;
        }
        cube.dirtyMask |= hit;
        if (kind === 'static') cube.staticDirtyMask |= hit;
      }
    },
    /** New cubes win when doing so leaves enough slots to meet every dirty face's deadline. */
    plan(frame: number, budget: number): readonly PointShadowFaceJob[] {
      const limit = Math.min(cubes.size * POINT_SHADOW_FACE_COUNT, Math.floor(budget));
      if (limit <= 0) return [];
      const pending: (PointShadowFaceJob & { activating: boolean })[] = [];
      for (const [light, cube] of cubes) {
        for (let face = 0; face < POINT_SHADOW_FACE_COUNT; face++) {
          if (cube.dirtyMask & (1 << face)) {
            pending.push({
              light,
              face,
              dirtySince: cube.since[face]!,
              staticDirty: Boolean(cube.staticDirtyMask & (1 << face)),
              activating: cube.missingMask !== 0,
            });
          }
        }
      }
      const oldest = (a: PointShadowFaceJob, b: PointShadowFaceJob) =>
        a.dirtySince - b.dirtySince || a.light - b.light || a.face - b.face;
      pending.sort((a, b) => Number(b.activating) - Number(a.activating) || oldest(a, b));
      const jobs: PointShadowFaceJob[] = [];
      while (jobs.length < limit && pending.length) {
        const preferred = pending[0]!;
        const remaining = pending.slice(1).sort(oldest);
        const slots = limit - jobs.length - 1;
        const feasible = remaining.every(
          (job, i) =>
            i + 1 <= slots + Math.max(0, job.dirtySince + POINT_SHADOW_MAX_AGE - 1 - frame) * limit,
        );
        const chosen = feasible ? preferred : [...pending].sort(oldest)[0]!;
        pending.splice(pending.indexOf(chosen), 1);
        jobs.push({
          light: chosen.light,
          face: chosen.face,
          dirtySince: chosen.dirtySince,
          staticDirty: chosen.staticDirty,
        });
      }
      return jobs;
    },
    /** A face becomes clean only on a successful submission. */
    complete({ light, face }: PointShadowFaceJob, frame: number): void {
      const cube = cubes.get(light);
      if (!cube) return;
      cube.dirtyMask &= ~(1 << face);
      cube.staticDirtyMask &= ~(1 << face);
      const wasIncomplete = cube.missingMask !== 0;
      cube.missingMask &= ~(1 << face);
      if (wasIncomplete && cube.missingMask === 0) cube.readyFrame = frame;
    },
    dirtyMask(id: number): number {
      return cubes.get(id)?.dirtyMask ?? 0;
    },
    staticDirtyMask(id: number): number {
      return cubes.get(id)?.staticDirtyMask ?? 0;
    },
    fade(id: number, frame: number): number {
      const cube = cubes.get(id);
      if (!cube || cube.missingMask !== 0 || cube.readyFrame === undefined) return 0;
      const elapsed = frame - cube.readyFrame + 1;
      return Math.max(0, Math.min(1, elapsed / POINT_SHADOW_FADE_FRAMES));
    },
  };
}
