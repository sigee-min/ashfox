/**
 * The road network of every zone as one graph of centre cells, cut into the places a road light is
 * due first and the runs between them. A cell is its own identity, so the result does not depend on
 * how the streets were split into edges or in which order they come.
 */
import { compareText } from '@ashfox/internal-contracts';
import { cellKey } from './surfaceMix';

export interface RoadNode {
  readonly x: number;
  readonly z: number;
  readonly zone: number;
  /** The light policy of the street through the cell, if it has one. */
  readonly light: string | undefined;
  /** A square or a bridge deck, else open street. */
  readonly surface: string;
  readonly next: Set<RoadNode>;
}

export interface RoadLine {
  readonly zone: number;
  readonly light: string | undefined;
  readonly cells: readonly { readonly x: number; readonly z: number }[];
}

export interface Anchor {
  readonly kind: 'junction' | 'entrance';
  readonly node: RoadNode;
  /** The run that leads away from it; empty for a junction. */
  readonly run: readonly RoadNode[];
  /** The middle of what it marks: of all the forks of a junction. */
  readonly mid: { readonly x: number; readonly z: number };
}

export interface Road {
  readonly anchors: readonly Anchor[];
  /** Runs between anchors under one policy, each from its lesser end. */
  readonly runs: readonly (readonly RoadNode[])[];
}

type Cell = { readonly x: number; readonly z: number };
const order = (a: Cell, b: Cell) => a.x - b.x || a.z - b.z;
const neighbours = (node: RoadNode) => [...node.next].sort(order);

const graphOf = (lines: readonly RoadLine[], surfaces: ReadonlyMap<string, string>) => {
  const nodes = new Map<string, RoadNode>();
  // A cell that streets of two policies share takes the one first by name.
  const ranked = [...lines].sort((a, b) => compareText(a.light ?? '~', b.light ?? '~'));
  for (const { zone, light, cells } of ranked) {
    let before: RoadNode | undefined;
    for (const { x, z } of cells) {
      const key = cellKey(x, z);
      let node = nodes.get(key);
      if (!node) {
        const surface = surfaces.get(key) ?? 'street';
        nodes.set(key, (node = { x, z, zone, light, surface, next: new Set() }));
      }
      if (before && before !== node) {
        before.next.add(node);
        node.next.add(before);
      }
      before = node;
    }
  }
  return [...nodes.values()].sort(order);
};

/** Where a street leaves a square or a bridge, or ends in the open. */
const isEntrance = (node: RoadNode) =>
  node.surface === 'street' &&
  (node.next.size === 1 || [...node.next].some((other) => other.surface !== 'street'));

const isFork = (node: RoadNode) => node.next.size > 2;

/**
 * One fork for each junction of streets: forks that touch are one, named by its least cell. A
 * square is lit by its entrances.
 */
const junctionsOf = (nodes: readonly RoadNode[]) => {
  const seen = new Set<RoadNode>();
  return nodes.flatMap((node): Anchor[] => {
    if (!isFork(node) || node.surface !== 'street' || seen.has(node)) return [];
    const queue = [node];
    seen.add(node);
    for (const at of queue)
      for (const other of at.next)
        if (isFork(other) && !seen.has(other)) {
          seen.add(other);
          queue.push(other);
        }
    const halfway = (of: readonly number[]) => (Math.min(...of) + Math.max(...of)) / 2;
    const mid = { x: halfway(queue.map(({ x }) => x)), z: halfway(queue.map(({ z }) => z)) };
    return [{ kind: 'junction', node, run: [], mid }];
  });
};

/**
 * Where a street with lamps along it runs on as one without, or under another policy: the mouth
 * of a settlement, marked once, on the side that has them.
 */
const isMouth = (node: RoadNode, urban: Urban) =>
  node.next.size === 2 &&
  urban(node.light) &&
  [...node.next].some(
    (other) =>
      other.light !== node.light &&
      // Of two sides with lamps, the one first by name.
      (!urban(other.light) || compareText(node.light!, other.light!) < 0),
  );

const runsOf = (nodes: readonly RoadNode[]) => {
  const walked = new Set<string>();
  const step = (a: RoadNode, b: RoadNode) =>
    [a, b]
      .sort(order)
      .map(({ x, z }) => cellKey(x, z))
      .join('|');
  const breaks = (node: RoadNode) =>
    node.next.size !== 2 ||
    isEntrance(node) ||
    [...node.next].some((other) => other.light !== node.light);
  const walk = (from: RoadNode, to: RoadNode) => {
    const run = [from];
    let [before, at] = [from, to];
    for (;;) {
      walked.add(step(before, at));
      run.push(at);
      if (breaks(at)) break;
      const on = neighbours(at).find((other) => other !== before)!;
      if (walked.has(step(at, on))) break;
      [before, at] = [at, on];
    }
    const [a, b] = [run[0]!, run[run.length - 1]!];
    const turn = order(a, b) || order(run[1]!, run[run.length - 2]!);
    return turn > 0 ? run.reverse() : run;
  };
  const runs: RoadNode[][] = [];
  // Breaks first, then whatever is left: a ring has none.
  for (const from of [...nodes.filter(breaks), ...nodes])
    for (const to of neighbours(from)) if (!walked.has(step(from, to))) runs.push(walk(from, to));
  return runs.sort((a, b) => order(a[0]!, b[0]!) || order(a[1]!, b[1]!));
};

type Urban = (light: string | undefined) => boolean;

export const roadOf = (
  lines: readonly RoadLine[],
  surfaces: ReadonlyMap<string, string>,
  urban: Urban,
): Road => {
  const nodes = graphOf(lines, surfaces);
  const runs = runsOf(nodes);
  const leading = new Map<RoadNode, readonly RoadNode[]>();
  for (const run of runs)
    for (const way of [run, [...run].reverse()]) {
      const [node, on] = way;
      // Away from what it is the entrance of.
      const out = on!.surface !== 'street' || (isMouth(node!, urban) && on!.light !== node!.light);
      if (!leading.has(node!) && !out) leading.set(node!, way);
    }
  const anchors: Anchor[] = [
    ...junctionsOf(nodes),
    ...nodes
      .filter((node) => (isEntrance(node) && !isFork(node)) || isMouth(node, urban))
      .map((node): Anchor => {
        return { kind: 'entrance', node, run: leading.get(node) ?? [node], mid: node };
      }),
  ];
  return { anchors, runs };
};
