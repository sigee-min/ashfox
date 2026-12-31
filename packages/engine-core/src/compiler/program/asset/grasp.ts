// One grasp point per hand: the centre of the palm a body marks `grasp = true`, otherwise the
// skeleton's held-prop bind (mirrored for the other hand). The held joint, the geometry baked on it
// and every grip socket of the hand derive from that point.
import type { SourceSpan } from '../../../project/program/asset/contract';
import {
  composeAssetFrames,
  type AssetExactFrame,
  type AssetExactUnitVector,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
  type TypedRigContract,
  type TypedRigSocket,
  type TypedSkeleton,
} from './ir';
import {
  addExact,
  assetExactNumber,
  assetNumberValue,
  assetVectorValue,
  type AssetExactNumber,
} from './value';

export interface GraspInput {
  readonly rig: TypedRigContract;
  readonly skeleton: TypedSkeleton;
  readonly world: Map<string, AssetExactFrame>;
  readonly layouts: Map<string, AssetExactFrame>;
  readonly instances: readonly InstantiatedComponentInstance[];
  readonly issue: (path: string, span: SourceSpan, code: string, message: string) => void;
}

const vec = (map: (i: 0 | 1 | 2) => AssetExactNumber): AssetExactUnitVector =>
  Object.freeze([map(0), map(1), map(2)]);
const add = (a: AssetExactUnitVector, b: AssetExactUnitVector) => vec((i) => addExact(a[i], b[i]));
const negate = (a: AssetExactUnitVector) =>
  vec((i) => assetExactNumber(-a[i].numerator, a[i].denominator, a[i].unit));
const mirrorX = (a: AssetExactUnitVector): AssetExactUnitVector =>
  Object.freeze([assetExactNumber(-a[0].numerator, a[0].denominator, a[0].unit), a[1], a[2]]);

const unitProperty = (node: InstantiatedGeometryNode, name: string) => {
  const value = node.properties.find((p) => p.name === name)?.value;
  return value?.kind === 'vector' && value.type === 'vec3<unit>'
    ? vec((i) => value.values[i]!.value as AssetExactNumber)
    : null;
};

const marksGrasp = (node: InstantiatedGeometryNode) => {
  const value = node.properties.find((p) => p.name === 'grasp')?.value;
  return value?.kind === 'boolean' && value.value;
};

const heldChild = (rig: TypedRigContract, joint: string) =>
  Object.keys(rig.joints).find(
    (id) => rig.joints[id]!.parent === joint && rig.joints[id]!.attachment === 'held',
  );

const gripSockets = (rig: TypedRigContract, joint: string) =>
  Object.entries(rig.sockets).filter(
    ([, socket]) => socket.joint === joint && socket.contract.socketRole === 'grip',
  );

/** Palm centres in model space, keyed by the joint that carries the palm. */
const palmCentres = (input: GraspInput) => {
  const { rig, issue } = input;
  const palms = new Map<string, AssetExactUnitVector>();
  const visit = (node: InstantiatedGeometryNode) => {
    node.children.forEach(visit);
    if (!marksGrasp(node)) return;
    const joint = node.attachmentBoneId ?? '';
    const held = heldChild(rig, joint);
    const at = unitProperty(node, 'at');
    const size = unitProperty(node, 'size');
    const grips = gripSockets(rig, joint).length + (held ? gripSockets(rig, held).length : 0);
    if (!rig.joints[joint] || !grips || !at || !size || palms.has(joint)) {
      const reason = 'grasp marks one palm box on a hand joint that has a grip socket.';
      issue(node.sourcePath, node.span, 'asset.invalid-grasp', reason);
      return;
    }
    const half = vec((i) => assetExactNumber(size[i].numerator, size[i].denominator * 2n, 'unit'));
    palms.set(joint, add(at, half));
  };
  for (const instance of input.instances) instance.geometry.forEach(visit);
  return palms;
};

const shift = (
  node: InstantiatedGeometryNode,
  by: AssetExactUnitVector,
): InstantiatedGeometryNode => {
  // A geometry bone's origin is pivot + at, so only one of them moves.
  const moved =
    node.kind !== 'bone'
      ? ['at', 'pivot']
      : [node.properties.some((p) => p.name === 'pivot') ? 'pivot' : 'at'];
  return {
    ...node,
    properties: node.properties.map((p) => {
      const point = moved.includes(p.name) ? unitProperty(node, p.name) : null;
      if (!point) return p;
      const values = add(point, by).map((v) =>
        assetNumberValue(assetExactNumber(v.numerator, v.denominator, 'unit')),
      );
      return { ...p, value: assetVectorValue(values, 'vec3<unit>') };
    }),
    children: node.children.map((child) => shift(child, by)),
  };
};

/** Seats every hand on its grasp, updating the held joint's frames in `world` and `layouts`. */
export const seatGrasps = (input: GraspInput) => {
  const { rig, skeleton, world, layouts } = input;
  const palms = palmCentres(input);
  const binds: Record<string, AssetExactFrame> = { ...skeleton.binds };
  const moves = new Map<string, AssetExactUnitVector>();
  const local = new Map<string, AssetExactUnitVector>();
  for (const [joint, centre] of palms) {
    const hand = layouts.get(joint)!;
    const point = add(centre, negate(hand.origin));
    local.set(joint, point);
    const held = heldChild(rig, joint);
    if (!held) continue;
    moves.set(held, add(centre, negate(layouts.get(held)!.origin)));
    binds[held] = { ...binds[held]!, origin: point };
    world.set(held, composeAssetFrames(world.get(joint)!, binds[held]!)!);
    layouts.set(held, { ...layouts.get(held)!, origin: centre });
  }
  const graspOf = (joint: string): AssetExactUnitVector | undefined => {
    const held = heldChild(rig, joint);
    return local.get(joint) ?? (held ? binds[held]?.origin : undefined);
  };
  const sockets: Record<string, TypedRigSocket> = { ...rig.sockets };
  for (const [joint, { mirror }] of Object.entries(rig.joints)) {
    const other = mirror ? graspOf(mirror) : undefined;
    const point = graspOf(joint) ?? (other && mirrorX(other));
    if (!point) continue;
    for (const [id, socket] of gripSockets(rig, joint))
      sockets[id] = {
        ...socket,
        frame: { ...socket.frame, origin: add(point, socket.frame.origin) },
      };
  }
  const instances = input.instances.map((instance) => ({
    ...instance,
    geometry: instance.geometry.map((node) => {
      const by = moves.get(node.attachmentBoneId ?? '');
      return by ? shift(node, by) : node;
    }),
  }));
  return { binds, sockets, instances };
};
