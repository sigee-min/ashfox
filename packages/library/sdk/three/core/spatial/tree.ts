import * as THREE from 'three';
import {
  spatialFeatures,
  type SpatialBody,
  type SpatialInstance,
  type SpatialPoint,
} from '../../../spec/spatial';

type Feature = ReturnType<typeof spatialFeatures> extends Generator<infer F> ? F : never;
type ProxyBounds = { min: [number, number, number]; max: [number, number, number] };
export interface SpatialProxy
  extends ProxyBounds, Pick<Feature, 'layer' | 'surface' | 'frame' | 'points'> {
  readonly id: string;
  readonly entity: SpatialInstance;
  aligned: boolean;
  update?: () => void;
}

export type SpatialTree = SpatialProxy | (ProxyBounds & { left: SpatialTree; right: SpatialTree });
export function intersects(a: ProxyBounds, b: ProxyBounds) {
  return (
    a.max[0] >= b.min[0] &&
    a.min[0] <= b.max[0] &&
    a.max[1] >= b.min[1] &&
    a.min[1] <= b.max[1] &&
    a.max[2] >= b.min[2] &&
    a.min[2] <= b.max[2]
  );
}

function enclose(points: readonly SpatialPoint[]) {
  const min: [number, number, number] = [Infinity, Infinity, Infinity],
    max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  return fit(points, { min, max });
}
function fit(points: readonly SpatialPoint[], bounds: ProxyBounds) {
  const { min, max } = bounds;
  min.fill(Infinity);
  max.fill(-Infinity);
  for (const p of points)
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, p[i]!);
      max[i] = Math.max(max[i]!, p[i]!);
    }
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite))
    throw new Error('Nonfinite spatial proxy');
  return bounds;
}

const emptyCorners: [number, number, number][] = [];
function isBox(points: readonly SpatialPoint[], { min, max }: ProxyBounds) {
  let mask = 0;
  for (const p of points) {
    let corner = 0;
    for (let i = 0; i < 3; i++) {
      if (p[i] === max[i]) corner |= 1 << i;
      else if (p[i] !== min[i]) return false;
    }
    mask |= 1 << corner;
  }
  return mask === 255;
}

// Partition in place at the midpoint of the widest axis. A median split
// keeps coincident placements and skewed distributions logarithmically deep.
function split(items: SpatialTree[], start = 0, end = items.length): SpatialTree {
  if (end - start === 1) return items[start]!;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let j = start; j < end; j++) {
    const item = items[j]!;
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, item.min[i]!);
      max[i] = Math.max(max[i]!, item.max[i]!);
    }
  }
  let axis = 0;
  for (let i = 1; i < 3; i++) if (max[i]! - min[i]! > max[axis]! - min[axis]!) axis = i;
  const pivot = min[axis]! + max[axis]!;
  let mid = start;
  for (let i = start; i < end; i++) {
    const p = items[i]!;
    if (p.min[axis]! + p.max[axis]! >= pivot) continue;
    items[i] = items[mid]!;
    items[mid++] = p;
  }
  const margin = Math.ceil((end - start) / 4);
  if (mid < start + margin || mid > end - margin) mid = (start + end) >> 1;
  return { min, max, left: split(items, start, mid), right: split(items, mid, end) };
}

// Each spatial leaf also names placements of its eight neighbours. Reject whole
// immutable bodies before transforming their features, including interior props.
export class SpatialClip {
  private readonly local = new WeakMap<SpatialBody, THREE.Box3>();
  private readonly box = new THREE.Box3();
  private readonly matrix = new THREE.Matrix4();
  private readonly point = new THREE.Vector3();
  private readonly identity: SpatialInstance['root'] = {
    pos: [0, 0, 0],
    basis: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
  constructor(private readonly meters: number) {}
  outside(entity: SpatialInstance, clip: ProxyBounds) {
    if (entity.poses) return false;
    let local = this.local.get(entity.body);
    if (!local) {
      local = new THREE.Box3();
      for (const f of spatialFeatures({ ...entity, root: this.identity }, this.meters)) {
        for (const p of f.points) local.expandByPoint(this.point.fromArray(p));
      }
      this.local.set(entity.body, local);
    }
    const {
      pos,
      basis: [x, y, z],
    } = entity.root;
    this.matrix.set(
      x[0],
      y[0],
      z[0],
      pos[0],
      x[1],
      y[1],
      z[1],
      pos[1],
      x[2],
      y[2],
      z[2],
      pos[2],
      0,
      0,
      0,
      1,
    );
    const { min, max } = this.box.copy(local).applyMatrix4(this.matrix);
    return max.x < clip.min[0] || min.x > clip.max[0] || max.z < clip.min[2] || min.z > clip.max[2];
  }
}

export function combineTrees(items: SpatialTree[]) {
  return items.length ? split(items) : undefined;
}

export function indexInstances(
  instances: Iterable<SpatialInstance>,
  meters: number,
  clip?: ProxyBounds,
  bodies?: SpatialClip,
  doors?: Map<string, SpatialTree>,
) {
  const proxies: SpatialTree[] = [];
  for (const entity of instances) {
    const joints = doors && entity.poses ? ([] as SpatialTree[]) : undefined;
    if (!joints && clip && bodies?.outside(entity, clip)) continue;
    for (const f of spatialFeatures(entity, meters)) {
      const bounds = enclose(f.points);
      const moving = f.frame !== undefined && entity.poses?.has(f.frame) && joints;
      const fixed = clip && !moving;
      if (fixed && !intersects(bounds, clip)) continue;
      const aligned = isBox(f.points, bounds);
      (moving || proxies).push({
        layer: f.layer,
        surface: f.surface,
        frame: f.frame,
        points: fixed && aligned ? emptyCorners : f.points,
        update: fixed ? undefined : f.update,
        ...bounds,
        id: JSON.stringify([entity.id, f.index]),
        entity,
        aligned,
      });
    }
    if (joints?.length) doors!.set(entity.id, combineTrees(joints)!);
  }
  return combineTrees(proxies);
}

export function refit(tree: SpatialTree) {
  if ('left' in tree) {
    refit(tree.left);
    refit(tree.right);
    for (let i = 0; i < 3; i++) {
      tree.min[i] = Math.min(tree.left.min[i]!, tree.right.min[i]!);
      tree.max[i] = Math.max(tree.left.max[i]!, tree.right.max[i]!);
    }
  } else {
    tree.update!();
    fit(tree.points, tree);
    tree.aligned = isBox(tree.points, tree);
  }
}
