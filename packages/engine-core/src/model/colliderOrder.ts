import type { Vec3 } from './identity';

export interface BoxBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface AvlNode {
  readonly id: number;
  left: AvlNode | null;
  right: AvlNode | null;
  parent: AvlNode | null;
  h: number;
}

export interface OrderedIndex {
  root: AvlNode | null;
  readonly byId: Map<number, AvlNode>;
}

export interface OrderedScanState {
  readonly boxes: readonly BoxBounds[];
  readonly alive: Uint8Array;
  readonly seenMark: Int32Array;
  readonly stamp: number;
  readonly onNeighbor: (k: number) => void;
}

export const compareBoxKey = (a: BoxBounds, ia: number, b: BoxBounds, ib: number): number => {
  if (a.min[0] !== b.min[0]) return a.min[0] < b.min[0] ? -1 : 1;
  if (a.min[1] !== b.min[1]) return a.min[1] < b.min[1] ? -1 : 1;
  if (a.min[2] !== b.min[2]) return a.min[2] < b.min[2] ? -1 : 1;
  return ia - ib;
};

const height = (n: AvlNode | null): number => (n ? n.h : 0);

const updateHeight = (n: AvlNode): void => {
  const lh = height(n.left);
  const rh = height(n.right);
  n.h = (lh > rh ? lh : rh) + 1;
};

const balanceFactor = (n: AvlNode): number => height(n.left) - height(n.right);

const replaceChild = (
  index: OrderedIndex,
  parent: AvlNode | null,
  oldChild: AvlNode,
  newChild: AvlNode | null,
): void => {
  if (newChild) newChild.parent = parent;
  if (!parent) index.root = newChild;
  else if (parent.left === oldChild) parent.left = newChild;
  else parent.right = newChild;
};

const rotateLeft = (index: OrderedIndex, x: AvlNode): AvlNode => {
  const y = x.right!;
  const b = y.left;
  replaceChild(index, x.parent, x, y);
  y.left = x;
  x.parent = y;
  x.right = b;
  if (b) b.parent = x;
  updateHeight(x);
  updateHeight(y);
  return y;
};

const rotateRight = (index: OrderedIndex, y: AvlNode): AvlNode => {
  const x = y.left!;
  const b = x.right;
  replaceChild(index, y.parent, y, x);
  x.right = y;
  y.parent = x;
  y.left = b;
  if (b) b.parent = y;
  updateHeight(y);
  updateHeight(x);
  return x;
};

const rebalanceUp = (index: OrderedIndex, start: AvlNode | null): void => {
  let cur = start;
  while (cur) {
    updateHeight(cur);
    const bf = balanceFactor(cur);
    if (bf > 1) {
      if (balanceFactor(cur.left!) < 0) rotateLeft(index, cur.left!);
      cur = rotateRight(index, cur);
    } else if (bf < -1) {
      if (balanceFactor(cur.right!) > 0) rotateRight(index, cur.right!);
      cur = rotateLeft(index, cur);
    }
    cur = cur.parent;
  }
};

const buildBalanced = (
  ids: readonly number[],
  lo: number,
  hi: number,
  parent: AvlNode | null,
  byId: Map<number, AvlNode>,
): AvlNode | null => {
  if (lo >= hi) return null;
  const mid = (lo + hi) >> 1;
  const id = ids[mid]!;
  const node: AvlNode = { id, left: null, right: null, parent, h: 1 };
  byId.set(id, node);
  node.left = buildBalanced(ids, lo, mid, node, byId);
  node.right = buildBalanced(ids, mid + 1, hi, node, byId);
  updateHeight(node);
  return node;
};

export const buildOrderedIndex = (sortedIds: readonly number[]): OrderedIndex => {
  const byId = new Map<number, AvlNode>();
  const root = buildBalanced(sortedIds, 0, sortedIds.length, null, byId);
  return { root, byId };
};

export const insertOrdered = (
  index: OrderedIndex,
  boxes: readonly BoxBounds[],
  id: number,
): void => {
  if (index.byId.has(id)) return;
  const node: AvlNode = { id, left: null, right: null, parent: null, h: 1 };
  index.byId.set(id, node);
  if (!index.root) {
    index.root = node;
    return;
  }
  const box = boxes[id]!;
  let cur = index.root;
  while (true) {
    const goLeft = compareBoxKey(box, id, boxes[cur.id]!, cur.id) < 0;
    const next = goLeft ? cur.left : cur.right;
    if (!next) {
      if (goLeft) cur.left = node;
      else cur.right = node;
      node.parent = cur;
      break;
    }
    cur = next;
  }
  rebalanceUp(index, cur);
};

const minNode = (n: AvlNode): AvlNode => {
  let cur = n;
  while (cur.left) cur = cur.left;
  return cur;
};

const maxNode = (n: AvlNode): AvlNode => {
  let cur = n;
  while (cur.right) cur = cur.right;
  return cur;
};

const nextNode = (n: AvlNode): AvlNode | null => {
  if (n.right) return minNode(n.right);
  let cur: AvlNode | null = n;
  let p = cur.parent;
  while (p && cur === p.right) {
    cur = p;
    p = p.parent;
  }
  return p;
};

const prevNode = (n: AvlNode): AvlNode | null => {
  if (n.left) return maxNode(n.left);
  let cur: AvlNode | null = n;
  let p = cur.parent;
  while (p && cur === p.left) {
    cur = p;
    p = p.parent;
  }
  return p;
};

const spliceTwoChildNode = (index: OrderedIndex, node: AvlNode): AvlNode => {
  const succ = minNode(node.right!);
  const succParent = succ.parent!;
  const rebalanceStart = succParent === node ? succ : succParent;
  if (succParent !== node) {
    replaceChild(index, succParent, succ, succ.right);
    succ.right = node.right;
    node.right!.parent = succ;
  }
  replaceChild(index, node.parent, node, succ);
  succ.left = node.left;
  node.left!.parent = succ;
  return rebalanceStart;
};

const removeOrdered = (index: OrderedIndex, id: number): void => {
  const node = index.byId.get(id);
  if (!node) return;
  index.byId.delete(id);
  let rebalanceStart: AvlNode | null;
  if (!node.left || !node.right) {
    rebalanceStart = node.parent;
    replaceChild(index, node.parent, node, node.left ?? node.right);
  } else {
    rebalanceStart = spliceTwoChildNode(index, node);
  }
  node.left = null;
  node.right = null;
  node.parent = null;
  rebalanceUp(index, rebalanceStart);
};

export const repositionOrdered = (
  index: OrderedIndex,
  boxes: readonly BoxBounds[],
  id: number,
): void => {
  if (!index.byId.has(id)) return;
  removeOrdered(index, id);
  insertOrdered(index, boxes, id);
};

const lowerBoundOrdered = (
  index: OrderedIndex,
  boxes: readonly BoxBounds[],
  box: BoxBounds,
  id: number,
): AvlNode | null => {
  let cur = index.root;
  let res: AvlNode | null = null;
  while (cur) {
    if (compareBoxKey(boxes[cur.id]!, cur.id, box, id) < 0) {
      cur = cur.right;
    } else {
      res = cur;
      cur = cur.left;
    }
  }
  return res;
};

const scanOrderedDir = (
  scan: OrderedScanState,
  start: AvlNode | null,
  forward: boolean,
  limit: number,
  dead: number[],
): number => {
  const { alive, seenMark, stamp, onNeighbor } = scan;
  let used = 0;
  let cur = start;
  while (cur && used < limit) {
    const k = cur.id;
    cur = forward ? nextNode(cur) : prevNode(cur);
    if (!alive[k]) {
      dead.push(k);
      continue;
    }
    if (seenMark[k] === stamp) continue;
    seenMark[k] = stamp;
    used += 1;
    onNeighbor(k);
  }
  return used;
};

export const scanOrderedBounded = (
  scan: OrderedScanState,
  index: OrderedIndex,
  a: number,
  rem: number,
): number => {
  if (!index.root || rem <= 0) return rem;
  const start = lowerBoundOrdered(index, scan.boxes, scan.boxes[a]!, a);
  const pred = start ? prevNode(start) : maxNode(index.root);
  const dead: number[] = [];
  let left = rem;
  if (start) {
    const fwdLimit = pred ? Math.max(1, (rem + 1) >> 1) : rem;
    left -= scanOrderedDir(scan, start, true, fwdLimit, dead);
  }
  if (left > 0 && pred) {
    left -= scanOrderedDir(scan, pred, false, left, dead);
  }
  for (const id of dead) removeOrdered(index, id);
  return left;
};
