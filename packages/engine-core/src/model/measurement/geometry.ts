import { add3, mul3, sub3 } from '../../math/vec3';
import type { ProjectDocument } from '../document';
import type { Vec3 } from '../identity';
import {
  cubeGeometryPivot,
  cubeGeometryRotation,
  cubeUnrotatedBounds,
  nodeOrigin,
  type SceneNode,
} from '../scene';
import { primitiveLocalVertices } from '../primitives';
import { canonicalRotatePoint } from '../transform';
import type { MeasurementResult } from './contract';

export const cubeLocalCorners = (
  node: Extract<SceneNode, { kind: 'cube' }>,
  bakeOrientedBox = false,
): readonly Vec3[] => {
  const bounds = cubeUnrotatedBounds(node);
  const pivot = cubeGeometryPivot(node);
  const rot =
    bakeOrientedBox && node.geometryMode === 'oriented-box' ? cubeGeometryRotation(node) : null;
  const points: Vec3[] = [];
  for (const x of [bounds.from[0] - node.inflate, bounds.to[0] + node.inflate]) {
    for (const y of [bounds.from[1] - node.inflate, bounds.to[1] + node.inflate]) {
      for (const z of [bounds.from[2] - node.inflate, bounds.to[2] + node.inflate]) {
        const point = sub3([x, y, z], pivot);
        points.push(rot ? add3(canonicalRotatePoint(point, rot), pivot) : point);
      }
    }
  }
  return points;
};

export const localCorners = (node: SceneNode, bakeOrientedBox = false): readonly Vec3[] => {
  if (node.kind === 'cube') return cubeLocalCorners(node, bakeOrientedBox);
  if (node.kind === 'plane') {
    const { uAxis: u, vAxis: v, normal: n } = node.basis;
    const p = node.transform.pivot;
    const points: Vec3[] = [];
    for (const x of [0, node.size[0]]) {
      for (const y of [0, node.size[1]]) {
        points.push([
          u[0] * (x - p[0]) + v[0] * (y - p[1]) - n[0] * p[2],
          u[1] * (x - p[0]) + v[1] * (y - p[1]) - n[1] * p[2],
          u[2] * (x - p[0]) + v[2] * (y - p[1]) - n[2] * p[2],
        ]);
      }
    }
    return points;
  }
  if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
    return primitiveLocalVertices(node).map((pt) => sub3(pt, node.transform.pivot));
  }
  return [];
};

const measurementFail = (
  nodeId: string,
  reason: Extract<MeasurementResult, { ok: false }>['reason'],
  path = `scene.nodes.${nodeId}`,
): MeasurementResult => ({ ok: false, reason, path });

export const buildParentChain = (
  nodesById: ProjectDocument['scene']['nodes'],
  node: SceneNode,
  requestNodeId: string,
):
  | { readonly ok: true; readonly chain: readonly SceneNode[]; readonly seen: ReadonlySet<string> }
  | { readonly ok: false; readonly failure: MeasurementResult } => {
  const chain: SceneNode[] = [];
  const seen = new Set<string>();
  let current: SceneNode | undefined = node;
  while (current) {
    if (seen.has(current.id)) {
      return {
        ok: false,
        failure: measurementFail(
          requestNodeId,
          'invalid_geometry',
          `scene.nodes.${node.id}.parentId`,
        ),
      };
    }
    if (chain.length >= 128) {
      return { ok: false, failure: measurementFail(requestNodeId, 'budget_exceeded') };
    }
    seen.add(current.id);
    chain.push(current);
    if (current.parentId === null) break;
    const parentId: string = current.parentId;
    current = Object.prototype.hasOwnProperty.call(nodesById, parentId)
      ? nodesById[parentId]
      : undefined;
    if (!current || current.kind !== 'bone') {
      return {
        ok: false,
        failure: measurementFail(
          requestNodeId,
          'invalid_geometry',
          `scene.nodes.${node.id}.parentId`,
        ),
      };
    }
  }
  return { ok: true, chain, seen };
};

const transformVector = (vector: Vec3, owner: SceneNode): Vec3 =>
  canonicalRotatePoint(
    mul3(vector, owner.transform.scale),
    owner.kind === 'cube' ? cubeGeometryRotation(owner) : owner.transform.rotation,
  );

export const restVector = (local: Vec3, chain: readonly SceneNode[]): Vec3 =>
  chain.reduce(transformVector, local);

export const restPoint = (local: Vec3, chain: readonly SceneNode[]): Vec3 => {
  let point = local;
  for (let index = 0; index < chain.length; index += 1) {
    const owner = chain[index]!;
    const parent = chain[index + 1];
    const origin =
      owner.kind === 'cube'
        ? add3(cubeGeometryPivot(owner), owner.transform.position)
        : nodeOrigin(owner);
    const translation = sub3(origin, parent ? nodeOrigin(parent) : [0, 0, 0]);
    point = add3(transformVector(point, owner), translation);
  }
  return point;
};
