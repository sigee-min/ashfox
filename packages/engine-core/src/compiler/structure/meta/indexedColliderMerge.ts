import { ColliderBoundsIndex, type ColliderBounds } from './colliderBoundsIndex';

interface Candidate<T> {
  readonly first: number;
  readonly second: number;
  readonly partner: T;
  readonly score: number;
}

interface MergePolicy<T> {
  readonly pad: number;
  readonly tieOrder: 1 | -1;
  score(a: T, b: T): number | undefined;
  merge(a: T, b: T): T;
}

const preferred = <T>(
  a: Candidate<T> | undefined,
  b: Candidate<T> | undefined,
  tieOrder: 1 | -1,
): Candidate<T> | undefined => {
  if (!a || !b) return a ?? b;
  const order = a.score - b.score || tieOrder * (a.first - b.first || a.second - b.second);
  return order <= 0 ? a : b;
};

/** One candidate per earlier ID, with the global winner at the root. */
class CandidateTree<T> {
  private readonly nodes: (Candidate<T> | undefined)[];

  constructor(
    private readonly size: number,
    private readonly tieOrder: 1 | -1,
  ) {
    this.nodes = Array.from({ length: size * 2 });
  }

  get best(): Candidate<T> | undefined {
    return this.nodes[1];
  }

  offer(candidate: Candidate<T>): void {
    const previous = this.nodes[this.size + candidate.first];
    if (preferred(previous, candidate, this.tieOrder) === candidate) {
      this.set(candidate.first, candidate);
    }
  }

  set(id: number, candidate: Candidate<T> | undefined): void {
    let pos = this.size + id;
    this.nodes[pos] = candidate;
    while (pos > 1) {
      pos >>= 1;
      const winner = preferred(this.nodes[2 * pos], this.nodes[2 * pos + 1], this.tieOrder);
      if (this.nodes[pos] === winner) break;
      this.nodes[pos] = winner;
    }
  }
}

class ColliderMerge<T extends ColliderBounds> {
  private readonly boxes: (T | undefined)[];
  private readonly index: ColliderBoundsIndex;
  private readonly candidates: CandidateTree<T>;

  constructor(
    boxes: readonly T[],
    private readonly policy: MergePolicy<T>,
  ) {
    this.boxes = [...boxes];
    this.index = new ColliderBoundsIndex(boxes);
    this.candidates = new CandidateTree(boxes.length, policy.tieOrder);
  }

  private offer(first: number, second: number): void {
    const a = this.boxes[first]!;
    const b = this.boxes[second]!;
    const score = this.policy.score(a, b);
    if (score !== undefined) this.candidates.offer({ first, second, partner: b, score });
  }

  private refresh(first: number): void {
    this.candidates.set(first, undefined);
    for (const other of this.index.neighbors(this.boxes[first]!, this.policy.pad)) {
      if (first < other) this.offer(first, other);
    }
  }

  private combine({ first, second, partner }: Candidate<T>): void {
    const merged = this.policy.merge(this.boxes[first]!, partner);
    this.boxes[first] = merged;
    this.boxes[second] = undefined;
    this.index.set(second, undefined);
    this.index.set(first, merged);
    this.candidates.set(first, undefined);
    this.candidates.set(second, undefined);
    for (const other of this.index.neighbors(merged, this.policy.pad)) {
      if (other !== first) this.offer(Math.min(first, other), Math.max(first, other));
    }
  }

  run(): T[] {
    for (let id = 0; id < this.boxes.length; id += 1) this.refresh(id);
    for (let best = this.candidates.best; best; best = this.candidates.best) {
      // A stale winner is a lower bound on the surviving candidates for its row.
      // Only repair that row when it could win. New pairs are offered at insertion.
      if (this.boxes[best.second] !== best.partner) this.refresh(best.first);
      else this.combine(best);
    }
    return this.boxes.filter((box): box is T => box !== undefined);
  }
}

/** Stable input IDs preserve the order of the survivors and both merge tie rules. */
export const mergeIndexedColliders = <T extends ColliderBounds>(
  boxes: readonly T[],
  policy: MergePolicy<T>,
): T[] => (boxes.length < 2 ? [...boxes] : new ColliderMerge(boxes, policy).run());
