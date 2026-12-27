import { timelineResolver, type ExpressionMotionEntry, type Change } from './timeline';
import { freeze } from '../immutable';
import type { TransformChannel, TransformKeyframe } from './motion';
import type { SceneNode } from './scene';

export type { ExpressionMotionEntry } from './timeline';

export interface ExpressionMotionSlotSpec {
  readonly slot: string;
  readonly entries: readonly ExpressionMotionEntry[];
  readonly paired: readonly ExpressionMotionEntry[];
}

export const isExpressionVariantNode = (node: SceneNode) =>
  node.kind === 'locator' && node.patch !== undefined;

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
    if (node.kind !== 'locator' || !node.patch) continue;
    const { slot: id, key: variant, second } = node.patch;
    let group = groups.get(id);
    if (!group) {
      group = { nodes: [], variants: new Set(), rest: null };
      groups.set(id, group);
    }
    if (node.transform.scale[0] === 1) group.rest ??= variant;
    group.nodes.push({ id: node.id, variant, second });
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
    const changes = timeline(node.second ? spec.paired : spec.entries, slot.rest!);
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
