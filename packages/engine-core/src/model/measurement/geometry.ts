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
import type { GeometryMeasurementRequest, MeasurementResult } from './contract';

export const cubeLocalCorners = (node: Extract<SceneNode, { kind: 'cube' }>): readonly Vec3[] => {
  const bounds = cubeUnrotatedBounds(node);
  const pivot = cubeGeometryPivot(node);
  const points: Vec3[] = [];
  for (const x of [bounds.from[0] - node.inflate, bounds.to[0] + node.inflate]) {
    for (const y of [bounds.from[1] - node.inflate, bounds.to[1] + node.inflate]) {
      for (const z of [bounds.from[2] - node.inflate, bounds.to[2] + node.inflate]) {
        const point = sub3([x, y, z], pivot);
        points.push(point);
      }
    }
  }
  return points;
};

const planeLocalCorners = (node: Extract<SceneNode, { kind: 'plane' }>): readonly Vec3[] => {
  const { uAxis: u, vAxis: v, normal: n } = node.basis;
  const p = node.transform.pivot;
  const points: Vec3[] = [];
  for (const x of [0, node.size[0]]) {
    for (const y of [0, node.size[1]]) {
      const axis = (i: number): number => u[i]! * (x - p[0]) + v[i]! * (y - p[1]) - n[i]! * p[2];
      points.push([axis(0), axis(1), axis(2)]);
    }
  }
  return points;
};

export const localCorners = (node: SceneNode): readonly Vec3[] => {
  if (node.kind === 'cube') return cubeLocalCorners(node);
  if (node.kind === 'plane') return planeLocalCorners(node);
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

const isValidMeasurementRequest = (request: GeometryMeasurementRequest): boolean =>
  !Object.keys(request).some((key) => !['nodeId', 'scope', 'groundY', 'tolerance'].includes(key)) &&
  typeof request.nodeId === 'string' &&
  request.nodeId.length > 0 &&
  Number.isFinite(request.groundY) &&
  Number.isFinite(request.tolerance) &&
  request.tolerance >= 0 &&
  ['node', 'subtree'].includes(request.scope);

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

const accumulateNodeBounds = (
  node: SceneNode,
  chain: readonly SceneNode[],
  min: [number, number, number],
  max: [number, number, number],
  requestNodeId: string,
): MeasurementResult | null => {
  for (const local of localCorners(node)) {
    const point = restPoint(local, chain);
    if (!point.every(Number.isFinite)) return measurementFail(requestNodeId, 'invalid_geometry');
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis]!, point[axis]!);
      max[axis] = Math.max(max[axis]!, point[axis]!);
    }
  }
  return null;
};

const groundRelation = (
  signedGap: number,
  tolerance: number,
): 'above' | 'penetrating' | 'touching' => {
  if (signedGap > tolerance) return 'above';
  if (signedGap < -tolerance) return 'penetrating';
  return 'touching';
};

const accumulateEnvelope = (
  nodes: readonly SceneNode[],
  nodesById: ProjectDocument['scene']['nodes'],
  request: GeometryMeasurementRequest,
  min: [number, number, number],
  max: [number, number, number],
):
  | { readonly ok: true; readonly geometryCount: number }
  | { readonly ok: false; readonly failure: MeasurementResult } => {
  let geometryCount = 0;
  for (const node of nodes) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    if (request.scope === 'node' && node.id !== request.nodeId) continue;
    const chainResult = buildParentChain(nodesById, node, request.nodeId);
    if (!chainResult.ok) return chainResult;
    if (!chainResult.seen.has(request.nodeId)) continue;
    geometryCount += 1;
    const boundsFailure = accumulateNodeBounds(node, chainResult.chain, min, max, request.nodeId);
    if (boundsFailure) return { ok: false, failure: boundsFailure };
  }
  return { ok: true, geometryCount };
};

/** Measures the full primitive envelope, never alpha coverage or pair collision.
 * Canonical transforms follow the same pivot-relative hierarchy as the viewport. */
export const measureSceneGeometry = (
  document: ProjectDocument,
  request: GeometryMeasurementRequest,
): MeasurementResult => {
  if (!isValidMeasurementRequest(request)) {
    return measurementFail(request.nodeId, 'invalid_request', 'measurement');
  }
  const nodes = Object.values(document.scene.nodes);
  if (nodes.length > 4096) return measurementFail(request.nodeId, 'budget_exceeded', 'scene.nodes');
  if (!Object.prototype.hasOwnProperty.call(document.scene.nodes, request.nodeId)) {
    return measurementFail(request.nodeId, 'not_found');
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const envelope = accumulateEnvelope(nodes, document.scene.nodes, request, min, max);
  if (!envelope.ok) return envelope.failure;
  if (envelope.geometryCount === 0) return measurementFail(request.nodeId, 'empty_geometry');
  const signedGap = min[1]! - request.groundY;
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      nodeId: request.nodeId,
      scope: request.scope,
      pose: 'rest',
      space: 'model',
      envelope: 'full-primitives-including-hidden-and-alpha',
      geometryCount: envelope.geometryCount,
      bounds: { min, max },
      dimensions: sub3(max, min),
      ground: {
        y: request.groundY,
        tolerance: request.tolerance,
        signedGap,
        relation: groundRelation(signedGap, request.tolerance),
      },
    },
  };
};
