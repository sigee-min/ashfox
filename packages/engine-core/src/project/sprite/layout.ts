import { TEXTURE_MAX_RESOLUTION } from '../../textures/limits';
import type { SourceSpan } from '../source/contract';
import {
  SPRITE_LAYOUT_ENTRIES,
  SpriteInputError,
  type Plane,
  type Point,
  type CellOperation,
} from './contract';

export interface Site {
  readonly file: string;
  readonly span?: SourceSpan;
}

interface Anchor extends Site {
  readonly id: string;
  readonly at: Point;
}

type Repeat = { readonly count: number } & ({ readonly step: Point } | { readonly radius: number });

export interface Override extends Site {
  target: string;
  move?: Point;
  hide?: boolean;
  material?: string;
  mask?: Plane['mask'];
  turn?: number;
  mirror?: boolean;
}

export interface SpritePart extends Site {
  readonly id: string;
  readonly origin?: Point;
  readonly at?: Point;
  readonly relative?: Site & { readonly part: string; readonly anchor: string };
  readonly mirror?: boolean;
  readonly turn?: number;
  readonly repeat?: Repeat;
  readonly anchors?: readonly Anchor[];
  readonly plane?: Plane;
  readonly fill?: boolean;
  readonly overrides?: readonly Override[];
  readonly children?: readonly SpritePart[];
}

const fail = ({ file, span }: Site, expected: string, actual: string): never => {
  throw new SpriteInputError({
    code: 'sprite.contract',
    file,
    span,
    expected,
    actual,
  });
};

const zero: Point = [0, 0];
const extent = 2 * TEXTURE_MAX_RESOLUTION;
const point = (site: Site, [x, y]: Point): Point => {
  if (!Number.isInteger(x) || !Number.isInteger(y) || Math.max(Math.abs(x), Math.abs(y)) > extent)
    fail(site, 'bounded integer cell coordinates', String([x, y]));
  return [x, y];
};

const add = ([x, y]: Point, [u, v]: Point): Point => [x + u, y + v];

// Clockwise from +x, nearest cell, half away from zero. Snap trig noise
// within 1e-9 cells of a tie before rounding (e.g. cos(2π/3)).
const nearest = (v: number) => Math.sign(v) * Math.floor(Math.abs(v) + 0.5 + 1e-9) || 0;

const offset = (part: SpritePart, i: number): Point => {
  const { repeat, at = zero } = part;
  if (!repeat) return at;
  if ('step' in repeat) {
    const [x, y] = repeat.step;
    return add(at, [x * i, y * i]);
  }
  const angle = (2 * Math.PI * i) / repeat.count;
  return add(at, [
    nearest(repeat.radius * Math.cos(angle)),
    nearest(repeat.radius * Math.sin(angle)),
  ]);
};

const orient = ({ origin = zero, mirror, turn = 0 }: SpritePart, [u, v]: Point): Point => {
  const x = (u - origin[0]) * (mirror ? -1 : 1);
  const y = v - origin[1];
  switch (turn) {
    case 0:
      return [x, y];
    case 1:
      return [-y, x];
    case 2:
      return [-x, -y];
    default:
      return [y, -x];
  }
};

// Account for the whole expanded tree before building even the first sibling
// table. Bound both record count and retained UTF-16 path storage.
interface Budget {
  instances: number;
  entries: number;
  planes: number;
  characters: number;
}
const checkPart = (part: SpritePart, n: number, length: number, budget: Budget) => {
  const { anchors = [] } = part;
  const names = new Map<string, Anchor>();
  for (const edit of part.overrides ?? []) {
    budget.characters -= n * (length + 1 + edit.target.length);
    if (budget.characters < 0) fail(edit, 'bounded override paths', edit.target);
  }
  for (const anchor of anchors) {
    if (names.has(anchor.id)) fail(anchor, 'unique anchor', anchor.id);
    budget.characters -= n * (length + 1 + anchor.id.length);
    if (budget.characters < 0) fail(anchor, 'bounded anchor paths', anchor.id);
    names.set(anchor.id, anchor);
    point(anchor, anchor.at);
  }

  return names;
};

const maskSize = (mask: Plane['mask']) =>
  mask.reduce(
    (sum, op) => sum + (op.kind === 'patch' ? op.cells.length * op.cells[0]!.length : 1),
    0,
  );
type AnchorIndex = Map<SpritePart, Map<string, Anchor>>;
const measure = (
  parts: readonly SpritePart[],
  budget: Budget,
  index: AnchorIndex,
  copies = 1,
  depth = 1,
  prefix = 0,
) => {
  const ids = new Set<string>();
  for (const part of parts) {
    const { id, repeat, anchors = [], plane } = part;

    if (ids.has(id)) fail(part, 'unique sibling id', id);
    ids.add(id);
    const n = copies * (repeat?.count ?? 1);
    const length = prefix + id.length + (repeat ? 7 : 0);
    budget.instances -= n;
    budget.entries -= n * (anchors.length + (part.overrides?.length ?? 0));
    if (plane) {
      budget.planes -= n;
      budget.entries -= n * maskSize(plane.mask);
    }
    budget.characters -= n * length;
    if (
      depth > 32 ||
      budget.planes < 0 ||
      budget.instances < 0 ||
      budget.entries < 0 ||
      budget.characters < 0
    )
      fail(part, 'bounded sprite layout', id);

    index.set(part, checkPart(part, n, length, budget));
    if (part.children) measure(part.children, budget, index, n, depth + 1, length + 1);
  }
};

interface Instance {
  part: SpritePart;
  anchors: ReadonlyMap<string, Anchor>;
  at: Point;
  resolved?: boolean;
  edit?: Override;
}

// Follow forward references independently of paint order. Unwind iteratively
// so a long sibling chain cannot exhaust the JS stack.
const resolve = (start: Instance, scope: Map<string, Instance>) => {
  const stack: Instance[] = [];
  let node = start;
  while (!node.resolved && node.part.relative) {
    const ref = node.part.relative;
    if (node.resolved === false) fail(ref, 'acyclic anchor reference', ref.part);
    node.resolved = false;
    stack.push(node);
    node = scope.get(ref.part) ?? fail(ref, 'sibling instance', ref.part);
  }
  while (stack.length) {
    const child = stack.pop()!;
    const ref = child.part.relative!;
    const anchor = node.anchors.get(ref.anchor) ?? fail(ref, 'named anchor', ref.anchor);
    child.at = point(ref, add(child.at, add(node.at, orient(node.part, anchor.at))));
    child.resolved = true;
    node = child;
  }
};

type Transform = (p: Point) => Point;

// Clipped fills cover the canvas. Only the displacement turns with the parent.
const placement = (parent: Transform, part: SpritePart, at: Point): Transform => {
  if (!part.fill || !part.plane?.clip) return (p) => parent(add(at, orient(part, p)));
  const [x, y] = parent(at);
  const [u, v] = parent(zero);
  return ([a, b]) => [a + (x - u), b + (y - v)];
};

const siblings = (
  parts: readonly SpritePart[],
  anchorsByPart: AnchorIndex,
  prefix: string,
  edits: Map<string, Override>,
) => {
  const scope = new Map<string, Instance>();
  for (const part of parts) {
    for (let i = 0; i < (part.repeat?.count ?? 1); i++) {
      const key = part.repeat ? part.id + '[' + i + ']' : part.id;
      const edit = edits.get(prefix + key);
      edits.delete(prefix + key);
      scope.set(key, {
        part: edit
          ? {
              ...part,
              turn: edit.turn ?? part.turn,
              mirror: edit.mirror ?? part.mirror,
              plane: part.plane && edit.mask ? { ...part.plane, mask: edit.mask } : part.plane,
            }
          : part,
        edit,
        anchors: anchorsByPart.get(part)!,
        at: point(edit ?? part, add(offset(part, i), edit?.move ?? zero)),
      });
    }
  }
  return scope;
};

const checkExtent = (site: Site, op: CellOperation, world: Transform) => {
  if (op.kind === 'polygon') return op.points.forEach((p) => point(site, world(p)));
  if (op.kind === 'line') {
    point(site, world(op.from));
    point(site, world(op.to));
    return;
  }
  const [w, h] = op.kind === 'patch' ? [op.cells[0]!.length, op.cells.length] : op.size;
  point(site, world(op.at));
  point(site, world(add(op.at, [w - 1, h - 1])));
};

const axesFor = (world: Transform, [x, y]: Point): Plane['axes'] => {
  const [a, b] = world([1, 0]),
    [c, d] = world([0, 1]);
  if (a - x === 1 && d - y === 1) return undefined;
  return [
    [a - x, b - y],
    [c - x, d - y],
  ];
};

export const layoutBudget = () => ({
  instances: 16384,
  entries: SPRITE_LAYOUT_ENTRIES,
  characters: 1048576,
  planes: 96,
});
/** Resolve anchor dependencies in each sibling scope before drawing in declaration order. */
export const placeSpriteParts = (
  roots: readonly SpritePart[],
  ramps: ReadonlyMap<string, { ramp: readonly string[] }>,
  changes: ReadonlyMap<string, Override>,
  budget: Budget,
) => {
  const index: AnchorIndex = new Map();
  budget.planes = 96;
  measure(roots, budget, index);
  const layers: Plane[] = [];
  const anchors: { id: string; at: Point }[] = [];
  const edits = new Map(changes);
  const walk = (
    parts: readonly SpritePart[],
    parent: Transform,
    prefix: string,
    hidden: boolean,
  ) => {
    const scope = siblings(parts, index, prefix, edits);
    for (const [key, instance] of scope) {
      resolve(instance, scope);
      const { part, at, edit } = instance;
      const world = placement(parent, part, at);
      const id = prefix + key;
      const skip = hidden || !!edit?.hide;
      const origin = point(part, world(zero));
      for (const anchor of part.anchors ?? []) {
        const pos = point(anchor, world(anchor.at));
        if (!skip) anchors.push({ id: id + ':' + anchor.id, at: pos });
      }
      addOverrides(part, id, edits);
      if (part.plane) {
        checkPlane(instance, world, ramps, budget);
        if (!skip) emitPlane(layers, instance, id, prefix, world, origin);
      } else if (edit?.material || edit?.mask) fail(edit, 'painted plane', id);
      if (part.children) walk(part.children, world, id + '.', skip);
    }
  };
  walk(roots, (p) => p, '', false);
  for (const edit of edits.values()) fail(edit, 'existing override target', edit.target);
  return { layers, anchors };
};

const checkRamp = (edit: Override, p: Plane, count: number) => {
  const stops = [
    p.stop + Number(!!p.dither),
    p.top,
    p.shadow,
    p.outline,
    ...p.mask.map((op) => op.tone),
  ];
  if (stops.some((stop) => typeof stop === 'number' && stop >= count))
    fail(edit, 'material with all painted stops', edit.material ?? p.ramp);
};

const addOverrides = (part: SpritePart, id: string, edits: Map<string, Override>) => {
  for (const change of part.overrides ?? []) {
    const target = id + '.' + change.target;
    edits.set(target, { ...change, ...edits.get(target) });
  }
};

const checkPlane = (
  { part, edit }: Instance,
  world: Transform,
  ramps: ReadonlyMap<string, { ramp: readonly string[] }>,
  budget: Budget,
) => {
  const plane = part.plane!;
  if (edit?.mask) {
    budget.entries -= maskSize(edit.mask);
    if (budget.entries < 0) fail(edit, 'bounded sprite layout', edit.target);
  }
  for (const op of plane.mask) checkExtent(part, op, world);
  if (edit?.material || edit?.mask)
    checkRamp(edit, plane, ramps.get(edit.material ?? plane.ramp)?.ramp.length ?? 0);
};

const emitPlane = (
  layers: Plane[],
  { part, edit }: Instance,
  id: string,
  prefix: string,
  world: Transform,
  origin: Point,
) => {
  const plane = part.plane!;
  const clip = plane.clip && { ...plane.clip, target: prefix + plane.clip.target };
  // A hidden clip source leaves no coverage for its dependents.
  if (clip && !layers.some((layer) => layer.id === clip.target)) return;
  const ramp = edit?.material ?? plane.ramp;
  layers.push({ ...plane, id, clip, ramp, at: origin, axes: axesFor(world, origin) });
};
