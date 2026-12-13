import { timelineResolver, type ExpressionMotionEntry, type Change } from './timeline';
import { freeze } from '../immutable';
import { cleanVec3, cleanZero, cross3, dot3, normalize3 } from '../math/vec3';
import type { UvRect, Vec2, Vec3 } from './identity';
import type { TransformChannel, TransformKeyframe } from './motion';
import type { PlaneNode, SceneNode } from './scene';

export type ExpressionPlacement = 'front' | 'lateral_pair' | 'corner_wrap';

const EXPRESSION_PLANE_OFFSET = 0.02;
const SECOND_FRAME_TAG = 'expression-second-frame';
const EXPRESSION_VARIANT_TAG = 'expression-variant';
const EXPRESSION_SLOT_TAG_PREFIX = 'expression-slot:';
const EXPRESSION_KEY_TAG_PREFIX = 'expression:';
const EXPRESSION_PLACEMENT_TAG_PREFIX = 'expression-placement:';

export interface ExpressionVariantInput {
  readonly variant: string;
  readonly textureId: string;
  readonly uv: UvRect;
  readonly rotation?: 0 | 90 | 180 | 270;
  readonly coverageId: string;
}

interface ExpressionSlotPlaneSpec {
  readonly slotId: string;
  readonly parentId: string | null;
  readonly origin: Vec3;
  readonly size: Vec2;
  readonly uAxis: Vec3;
  readonly vAxis: Vec3;
  readonly position: Vec3;
  readonly rotation: Vec3;
  readonly pivot: Vec3;
  readonly visible: boolean;
  readonly placement?: ExpressionPlacement;
  readonly forward?: 'north' | 'south' | 'east' | 'west';
  readonly parentBounds?: Readonly<{ readonly min: Vec3; readonly max: Vec3 }>;
  readonly hasOrigin?: boolean;
  readonly hasUAxis?: boolean;
}

export type { ExpressionMotionEntry } from './timeline';

export interface ExpressionMotionSlotSpec {
  readonly slot: string;
  readonly entries: readonly ExpressionMotionEntry[];
  readonly paired: readonly ExpressionMotionEntry[];
}

/** True when a scene node was lowered from an `expression_slot` variant. */
export const isExpressionVariantNode = (node: SceneNode): boolean =>
  node.tags?.includes(EXPRESSION_VARIANT_TAG) ?? false;

/** Extract the declared slot identifier tag from an expression variant plane node. */
export const expressionSlotName = (node: SceneNode): string | null => {
  const tag = node.tags?.find((entry) => entry.startsWith(EXPRESSION_SLOT_TAG_PREFIX));
  return tag === undefined ? null : tag.slice(EXPRESSION_SLOT_TAG_PREFIX.length);
};

/** Extract the expression variant identifier tag from an expression variant plane node. */
export const expressionVariantName = (node: SceneNode): string | null => {
  const tag = node.tags?.find((entry) => entry.startsWith(EXPRESSION_KEY_TAG_PREFIX));
  return tag === undefined ? null : tag.slice(EXPRESSION_KEY_TAG_PREFIX.length);
};

/** Extract the placement mode tag (`front | lateral_pair | corner_wrap`) from an expression node. */
export const expressionSlotPlacement = (node: SceneNode): ExpressionPlacement => {
  const tag = node.tags?.find((entry) => entry.startsWith(EXPRESSION_PLACEMENT_TAG_PREFIX));
  const val = tag?.slice(EXPRESSION_PLACEMENT_TAG_PREFIX.length);
  return val === 'lateral_pair' || val === 'corner_wrap' ? val : 'front';
};

interface PlacementFrame {
  readonly suffix: '' | '/left' | '/right';
  readonly pos: Vec3;
  readonly uAxis: Vec3;
  readonly vAxis: Vec3;
  readonly normal: Vec3;
  readonly rotationYawDeg?: number;
  readonly placementTag?: ExpressionPlacement;
}

const forwardBasis = (
  forward: 'north' | 'south' | 'east' | 'west' = 'north',
): { readonly fwd: Vec3; readonly right: Vec3 } => {
  if (forward === 'south') return { fwd: [0, 0, 1], right: [-1, 0, 0] };
  if (forward === 'east') return { fwd: [1, 0, 0], right: [0, 0, 1] };
  if (forward === 'west') return { fwd: [-1, 0, 0], right: [0, 0, -1] };
  return { fwd: [0, 0, -1], right: [1, 0, 0] };
};

const horizontalUAxis = (normal: Vec3): Vec3 =>
  cleanVec3(normalize3([normal[2], 0, -normal[0]], 1e-8, [0, 0, 1]));

const combinePlanePos = (anchor: Vec3, position: Vec3, normal: Vec3): Vec3 => [
  anchor[0] + position[0] + normal[0] * EXPRESSION_PLANE_OFFSET,
  anchor[1] + position[1] + normal[1] * EXPRESSION_PLANE_OFFSET,
  anchor[2] + position[2] + normal[2] * EXPRESSION_PLANE_OFFSET,
];

const resolveAnchorMetrics = (spec: ExpressionSlotPlaneSpec, fwd: Vec3, right: Vec3) => {
  const pb = spec.parentBounds;
  const centerR = pb
    ? (pb.min[0] + pb.max[0]) * 0.5 * right[0] + (pb.min[2] + pb.max[2]) * 0.5 * right[2]
    : 0;
  const halfR = pb
    ? 0.5 *
      (Math.abs(pb.max[0] - pb.min[0]) * Math.abs(right[0]) +
        Math.abs(pb.max[2] - pb.min[2]) * Math.abs(right[2]))
    : 0;
  const rawOff = spec.hasOrigin ? Math.abs(dot3(spec.origin, right) - centerR) : halfR;
  const offsetR = spec.hasOrigin && rawOff < 1e-4 && pb ? halfR : rawOff;
  const y = spec.hasOrigin
    ? spec.origin[1]
    : pb
      ? pb.min[1] + (pb.max[1] - pb.min[1]) * 0.5 - spec.size[1] * 0.5
      : 0;
  const d0 = pb ? pb.min[0] * fwd[0] + pb.min[2] * fwd[2] : 0;
  const d1 = pb ? pb.max[0] * fwd[0] + pb.max[2] * fwd[2] : 0;
  return { centerR, offsetR, y, fwdMin: Math.min(d0, d1), fwdMax: Math.max(d0, d1) };
};

const composeXzPoint = (
  right: Vec3,
  rCoord: number,
  fwd: Vec3,
  fCoord: number,
  y: number,
): Vec3 => [right[0] * rCoord + fwd[0] * fCoord, y, right[2] * rCoord + fwd[2] * fCoord];

const buildLateralPairFrames = (spec: ExpressionSlotPlaneSpec): readonly PlacementFrame[] => {
  const { fwd, right } = forwardBasis(spec.forward);
  const { centerR, offsetR, y, fwdMin, fwdMax } = resolveAnchorMetrics(spec, fwd, right);
  const w = spec.size[0];
  let leftFwd = 0;
  if (spec.hasOrigin) {
    const baseFwd = dot3(spec.origin, fwd);
    leftFwd = spec.hasUAxis && dot3(spec.uAxis, fwd) > 0 ? baseFwd + w : baseFwd;
  } else if (spec.parentBounds) {
    const depth = fwdMax - fwdMin;
    const mid =
      w >= depth
        ? (fwdMin + fwdMax) * 0.5
        : Math.max(
            fwdMin + w * 0.5,
            Math.min(fwdMax - w * 0.5, fwdMax - Math.max(w * 0.5, depth * 0.42)),
          );
    leftFwd = mid + w * 0.5;
  }
  const rightFwd = leftFwd - w;
  const vAxis: Vec3 = [0, 1, 0];
  const leftN = cleanVec3([-right[0], 0, -right[2]]);
  const rightN = cleanVec3(right);
  return [
    {
      suffix: '/left',
      pos: combinePlanePos(
        composeXzPoint(right, centerR - offsetR, fwd, leftFwd, y),
        spec.position,
        leftN,
      ),
      uAxis: horizontalUAxis(leftN),
      vAxis,
      normal: leftN,
      placementTag: 'lateral_pair',
    },
    {
      suffix: '/right',
      pos: combinePlanePos(
        composeXzPoint(right, centerR + offsetR, fwd, rightFwd, y),
        spec.position,
        rightN,
      ),
      uAxis: horizontalUAxis(rightN),
      vAxis,
      normal: rightN,
      placementTag: 'lateral_pair',
    },
  ];
};

const cornerYawDegrees = (normal: Vec3): number =>
  cleanZero((Math.atan2(normal[0], normal[2]) * 180) / Math.PI);

const buildCornerWrapFrames = (spec: ExpressionSlotPlaneSpec): readonly PlacementFrame[] => {
  const { fwd, right } = forwardBasis(spec.forward);
  const { centerR, offsetR, y, fwdMax } = resolveAnchorMetrics(spec, fwd, right);
  const halfW = spec.size[0] * 0.5;
  const fwdFront = spec.parentBounds ? fwdMax : spec.hasOrigin ? dot3(spec.origin, fwd) : 0;
  const leftN = normalize3([fwd[0] - right[0], 0, fwd[2] - right[2]], 1e-8, [0, 0, 1]);
  const rightN = normalize3([fwd[0] + right[0], 0, fwd[2] + right[2]], 1e-8, [0, 0, 1]);
  const leftU = horizontalUAxis(leftN);
  const rightU = horizontalUAxis(rightN);
  const uAxis: Vec3 = [1, 0, 0];
  const vAxis: Vec3 = [0, 1, 0];
  const normal: Vec3 = [0, 0, 1];
  const leftCorner = composeXzPoint(right, centerR - offsetR, fwd, fwdFront, y);
  const rightCorner = composeXzPoint(right, centerR + offsetR, fwd, fwdFront, y);
  return [
    {
      suffix: '/left',
      pos: combinePlanePos(
        [leftCorner[0] - leftU[0] * halfW, y, leftCorner[2] - leftU[2] * halfW],
        spec.position,
        leftN,
      ),
      uAxis,
      vAxis,
      normal,
      rotationYawDeg: cornerYawDegrees(leftN),
      placementTag: 'corner_wrap',
    },
    {
      suffix: '/right',
      pos: combinePlanePos(
        [rightCorner[0] - rightU[0] * halfW, y, rightCorner[2] - rightU[2] * halfW],
        spec.position,
        rightN,
      ),
      uAxis,
      vAxis,
      normal,
      rotationYawDeg: cornerYawDegrees(rightN),
      placementTag: 'corner_wrap',
    },
  ];
};

const buildVariantPlaneNode = (
  spec: ExpressionSlotPlaneSpec,
  item: ExpressionVariantInput,
  frame: PlacementFrame,
  defaultVariant: string,
): PlaneNode => {
  const active = item.variant === defaultVariant;
  const id = `${spec.slotId}/${item.variant}${frame.suffix}`;
  const tags = [
    EXPRESSION_VARIANT_TAG,
    `${EXPRESSION_SLOT_TAG_PREFIX}${spec.slotId}`,
    `${EXPRESSION_KEY_TAG_PREFIX}${item.variant}`,
    ...(frame.suffix === '/right' ? [SECOND_FRAME_TAG] : []),
    ...(frame.placementTag ? [`${EXPRESSION_PLACEMENT_TAG_PREFIX}${frame.placementTag}`] : []),
  ];
  const rotY = cleanZero(spec.rotation[1] + (frame.rotationYawDeg ?? 0));
  const basis = freeze({
    normal: frame.normal,
    uAxis: frame.uAxis,
    vAxis: frame.vAxis,
    orientation: 'normal' as const,
  });
  return freeze({
    id,
    kind: 'plane' as const,
    name: id,
    parentId: spec.parentId,
    transform: freeze({
      position: freeze([...frame.pos] as Vec3),
      rotation: freeze([spec.rotation[0], rotY, spec.rotation[2]] as Vec3),
      scale: freeze((active ? [1, 1, 1] : [0, 0, 0]) as Vec3),
      pivot: freeze([...spec.pivot] as Vec3),
    }),
    visible: spec.visible,
    tags: freeze(tags),
    size: freeze([...spec.size] as Vec2),
    basis,
    sidedness: 'front' as const,
    coverageId: item.coverageId,
    faces: freeze({
      front: freeze({
        enabled: true,
        textureId: item.textureId,
        uv: item.uv,
        rotation: item.rotation ?? 0,
      }),
      back: freeze({ enabled: false, textureId: null }),
    }),
  });
};

/** Lower an expression slot and its variants into atlas-sharing 0.02u-offset PlaneNodes. */
export const buildExpressionVariantPlanes = (
  spec: ExpressionSlotPlaneSpec,
  variants: readonly ExpressionVariantInput[],
): readonly PlaneNode[] => {
  if (variants.length === 0) return [];
  const defaultVariant = variants.some((v) => v.variant === 'neutral')
    ? 'neutral'
    : variants[0]!.variant;
  let frames: readonly PlacementFrame[];
  if (spec.placement === 'lateral_pair') frames = buildLateralPairFrames(spec);
  else if (spec.placement === 'corner_wrap') frames = buildCornerWrapFrames(spec);
  else {
    const uAxis = normalize3(spec.uAxis, 1e-8, [0, 0, 1]);
    const vAxis = normalize3(spec.vAxis, 1e-8, [0, 0, 1]);
    const normal = normalize3(cross3(uAxis, vAxis), 1e-8, [0, 0, 1]);
    frames = [
      {
        suffix: '',
        pos: combinePlanePos(spec.origin, spec.position, normal),
        uAxis,
        vAxis,
        normal,
      },
    ];
  }
  return freeze(
    variants.flatMap((item) =>
      frames.map((frame) => buildVariantPlaneNode(spec, item, frame, defaultVariant)),
    ),
  );
};

const makeStepScaleKey = (
  chId: string,
  index: number,
  timeSeconds: number,
  on: boolean,
): TransformKeyframe =>
  freeze({
    id: `${chId}:k${index}`,
    timeSeconds,
    value: freeze((on ? [1, 1, 1] : [0, 0, 0]) as [number, number, number]),
    interpolation: 'step' as const,
  });

const visibilityChannel = (
  id: string,
  targetNodeId: string,
  events: readonly Change[],
  end: number | undefined,
): TransformChannel => {
  const keys: TransformKeyframe[] = [];

  if (events[0]?.time !== 0) keys.push(makeStepScaleKey(id, 0, 0, false));
  for (const event of events) keys.push(makeStepScaleKey(id, keys.length, event.time, event.on));
  if (end !== undefined) {
    keys.push(makeStepScaleKey(id, keys.length, end, events.at(-1)?.on ?? false));
  }
  return freeze({ id, targetNodeId, property: 'scale' as const, keys: freeze(keys) });
};

export const isSecondFrame = (node: SceneNode) =>
  node.tags?.some((tag) => tag === SECOND_FRAME_TAG) ?? false;

interface ExpressionSlot {
  readonly id: string;
  readonly nodes: readonly {
    readonly id: string;
    readonly variant: string;
    readonly second: boolean;
  }[];
  readonly variants: ReadonlySet<string>;
  readonly rest: string | null;
}

export type ExpressionSlots = Pick<ReadonlyMap<string, readonly ExpressionSlot[]>, 'get'>;

// Preserve first appearance for diagnostics, including partial qualified suffixes.
const collectSlots = (nodes: readonly SceneNode[]) => {
  const groups = new Map<
    string,
    { nodes: ExpressionSlot['nodes'][number][]; variants: Set<string>; rest: string | null }
  >();
  for (const node of nodes) {
    if (!isExpressionVariantNode(node)) continue;
    const id = expressionSlotName(node);
    const variant = expressionVariantName(node);
    if (id === null || variant === null) continue;
    let group = groups.get(id);
    if (!group) {
      group = { nodes: [], variants: new Set(), rest: null };
      groups.set(id, group);
    }
    if (node.transform.scale[0] === 1) group.rest ??= variant;
    group.nodes.push({ id: node.id, variant, second: isSecondFrame(node) });
    group.variants.add(variant);
  }
  return groups;
};

export const indexExpressionSlots = (nodes: readonly SceneNode[]): ExpressionSlots => {
  const groups = collectSlots(nodes);
  const index = new Map<string, ExpressionSlot[]>();
  for (const [id, group] of groups) {
    const slot = { id, ...group };
    let start = 0;
    while (true) {
      const name = id.slice(start);
      const matches = index.get(name) ?? [];
      matches.push(slot);
      index.set(name, matches);
      const slash = id.indexOf('/', start);
      if (slash < 0) break;
      start = slash + 1;
    }
  }
  return index;
};

export type ExpressionPlan = () => Record<string, TransformChannel>;

const channelPlanner = (remaining: number, durationSeconds?: number) => {
  const timeline = timelineResolver();
  const targets: {
    node: ExpressionSlot['nodes'][number];
    events: readonly Change[];
    end: number | undefined;
  }[] = [];
  const reserve = (
    node: ExpressionSlot['nodes'][number],
    spec: ExpressionMotionSlotSpec,
    slot: ExpressionSlot,
  ) => {
    const changes = timeline(node.second ? spec.paired : spec.entries, slot.rest ?? 'neutral');
    const events = changes.get(node.variant) ?? [];
    const last = events.at(-1)?.time ?? 0;
    const end =
      durationSeconds !== undefined && last < durationSeconds - 1e-6 ? durationSeconds : undefined;
    // Every channel costs at least one key, so the key limit also bounds target count.
    const count = events.length + Number(events[0]?.time !== 0) + Number(end !== undefined);
    if (count > remaining) return false;
    remaining -= count;
    targets.push({ node, events, end });
    return true;
  };
  const finish = (prefix: string) => {
    const emit: ExpressionPlan = () => {
      const channels: Record<string, TransformChannel> = Object.create(null);
      for (const { node, events, end } of targets) {
        const nodeId = node.id;
        const id = `${prefix}:${nodeId}:scale`;
        channels[id] = visibilityChannel(id, nodeId, events, end);
      }
      return channels;
    };
    return { remaining, emit };
  };
  return { reserve, finish };
};

/** Count sparse boundaries once and defer all target channels until every clip fits. */
export const planExpressionChannels = <T extends ExpressionMotionSlotSpec>(
  specs: readonly T[],
  slots: ExpressionSlots,
  remaining: number,
  durationSeconds?: number,
  clipId = '',
):
  | { readonly ok: true; readonly remaining: number; readonly emit: ExpressionPlan }
  | { readonly ok: false; readonly spec: T } => {
  const prefix = clipId ? `expression:${clipId}` : 'expression';
  const plan = channelPlanner(remaining, durationSeconds);
  for (const spec of specs) {
    if (!spec.entries.length) continue;
    for (const slot of slots.get(spec.slot) ?? []) {
      for (const node of slot.nodes) {
        if (!plan.reserve(node, spec, slot)) return { ok: false, spec };
      }
    }
  }
  return { ok: true, ...plan.finish(prefix) };
};
