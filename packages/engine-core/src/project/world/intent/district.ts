/** Compile each statement once, check the cost of the whole expansion, then instantiate. */
import type { SourceSpan } from '../../source/contract';
import { DEFAULT_WORKSPACE_LIMITS as limits } from '../../workspace/limits';
import type { ParsedWorldBlock, WorldStatement } from './parse';
import { statementFields } from './parse';
import type { DiagSink, ParsedWorldValue, WorldPackModule, WorldResolvedRef } from './types';
import { fieldsForBlock } from './schema';

type Values = Record<string, unknown>;
type Statement = ParsedWorldBlock<WorldStatement>;
type Extent = readonly [number, number];
export const zoneExtent = (size: Extent | undefined, host: Extent) => size ?? host;

export type Scope = {
  path: string;
  chain: string;
  terrain?: { name: string; size: Extent };
  frame: Frame;
  module?: WorldPackModule;
  /** Of a terrain that names a source: both places, and the spans written in the world. */
  use?: { label: string; spans: ReadonlySet<SourceSpan> };
};
export const scopeLabel = ({ chain, use }: Scope) =>
  [chain.slice(0, -1), use?.label].filter(Boolean).join(' ');
type Frame = { x: number; y: number; z: number; turn: number };
type Prepared = { values: Values; module?: WorldPackModule; body?: readonly Statement[] };
type Row = { block: ParsedWorldBlock; values: Values; fail: DiagSink };
export type Volume = { name: string; span: SourceSpan; values: Values; fail: DiagSink };

function rotate(x: number, z: number, turn: number) {
  return turn === 0
    ? ([x, z] as const)
    : turn === 1
      ? ([z, -x] as const)
      : turn === 2
        ? ([-x, -z] as const)
        : ([-z, x] as const);
}
// Rotate opposite boundaries, then take the lower corner. A cell occupies [x,x+1),
// while a continuous position or the origin of another frame has zero extent.
function box(frame: Frame, x: number, z: number, width = 0, depth = 0) {
  const [a, b] = rotate(x, z, frame.turn);
  const [c, d] = rotate(x + width, z + depth, frame.turn);
  return {
    x: frame.x + Math.min(a, c),
    z: frame.z + Math.min(b, d),
    width: Math.abs(c - a),
    depth: Math.abs(d - b),
  };
}
function point(frame: Frame, [x, y, z]: number[], extent = 0) {
  const at = box(frame, x!, z!, extent, extent);
  return [at.x, frame.y + y!, at.z];
}
function compose(frame: Frame, values: Values): Frame {
  const [x, y, z] = point(frame, values.origin as number[]);
  return { x: x!, y: y!, z: z!, turn: (frame.turn + Number(values.turn)) % 4 };
}

type Centers = Map<string, readonly [number, number]>;
function rectangle(frame: Frame, zone: boolean, name: string, v: Values, centers: Centers) {
  if (!v.at && !v.size) return;
  const [w, d] = v.size as Extent;
  // Zone bounds take the upper central cell, frontage the lower one.
  const center = (size: number) => Math.floor((size - (zone ? 0 : 1)) / 2);
  const [x, z] = Array.isArray(v.at) ? v.at : [0, 0];
  const bounds = box(frame, x - center(w), z - center(d), w, d);
  v.size = [bounds.width, bounds.depth];
  if (!zone && !v.at) return;
  const u = bounds.x + center(bounds.width),
    t = bounds.z + center(bounds.depth);
  if (zone) {
    const [dx, dz] = rotate(x, z, frame.turn);
    centers.set(name, [u - dx, t - dz]);
    if (!v.at) v.frame = 'terrain';
  }
  v.at = [u, t];
}

const directions = ['south', 'east', 'north', 'west'];
function transform(
  frame: Frame,
  kind: WorldStatement,
  name: string,
  v: Values,
  centers: Centers,
  cell: Reader['cell'],
) {
  for (const key of ['facing', 'mount', 'outward']) {
    const index = directions.indexOf(String(v[key]));
    if (index >= 0) v[key] = directions[(index + frame.turn) % 4];
  }
  if (kind === 'at') {
    const use = v.use as WorldResolvedRef;
    v.position = point(
      frame,
      v.position as number[],
      use.kind === 'structure' || cell?.(use) ? 1 : 0,
    );
  }
  if (kind === 'place' && Array.isArray(v.at)) {
    v.at = point(frame, v.at, 1);
    v.turn = (Number(v.turn ?? 0) + frame.turn) % 4;
  }
  if (kind === 'zone' || kind === 'plaza') rectangle(frame, kind === 'zone', name, v, centers);
  if (kind === 'volume') transformVolume(frame, v);
}

function transformVolume(frame: Frame, v: Values) {
  const low = v.low as number[],
    high = v.high as number[];
  const bounds = box(frame, low[0]!, low[2]!, high[0]! - low[0]!, high[2]! - low[2]!);
  v.low = [bounds.x, frame.y + low[1]!, bounds.z];
  v.high = [bounds.x + bounds.width, frame.y + high[1]!, bounds.z + bounds.depth];
  if (Array.isArray(v.axis_x) && Array.isArray(v.axis_z) && v.axis_x.length === v.axis_z.length) {
    const zs = v.axis_z;
    const axis = v.axis_x.map((x, i) => rotate(x, zs[i], frame.turn));
    v.axis_x = axis.map(([x]) => frame.x + x);
    v.axis_z = axis.map(([, z]) => frame.z + z);
  }
  if (Array.isArray(v.floor)) v.floor = v.floor.map((n) => n + frame.y / 2);
}

function budget() {
  let records = 0,
    text = 0,
    places = 0,
    population = 0,
    covers = 0;
  return (b: Statement, values: Values, scope: Scope, fail: DiagSink) => {
    const { kind, span } = b;
    records++;
    text += span.end.offset - span.start.offset + scope.chain.length;
    if (kind === 'place') places += Number(values.count);
    if (kind === 'populate') population += Number(values.count ?? 0);
    if (
      (kind === 'cover' && ++covers > 256) ||
      records > limits.maxImportEdges ||
      text > limits.maxSourceCodeUnits ||
      places > fieldsForBlock('place').count!.max! ||
      population > fieldsForBlock('populate').count!.max!
    )
      fail(
        'world.expansion-budget',
        'Expanded world exceeds the aggregate budget.',
        span,
        'Reduce repeated instances or counts.',
      );
  };
}

function qualify(
  b: Statement,
  scope: Scope,
  values: Values,
  instances: ReadonlyMap<string, Scope>,
  fail: DiagSink,
) {
  const prefix = scope.chain.replaceAll('.', '__');
  // Consume instance segments only. A trailing socket or sweep endpoint belongs to its owner.
  const local = (name: string) => {
    const parts = name.split('.');
    let id = prefix + parts.shift();
    while (parts.length && instances.has(id)) id += '__' + parts.shift();
    return [id, ...parts].join('.');
  };
  for (const [key, spec] of Object.entries(statementFields(b.kind))) {
    const raw = values[key];
    if (raw === undefined) continue;
    if (key === 'on' && scope.chain) {
      if (raw !== 'terrain')
        fail(
          'world.dangling-ref',
          'A district zone must name its containing terrain.',
          b.fields.on!.span,
          'Write on = terrain;',
        );
      const host = scope.terrain!;
      values.on = host.name;
      if (values.at) values.size = zoneExtent(values.size as Extent | undefined, host.size);
    } else if (spec.localRefs)
      values[key] = Array.isArray(raw) ? raw.map(local) : local(String(raw));
    else if (key === 'start' || key === 'end' || (key === 'outlet' && raw !== 'open'))
      values[key] = local(String(raw));
  }
}

const nameOf = (scope: Scope, b: Statement) => scope.chain.replaceAll('.', '__') + b.name;

interface Reader {
  packs: ReadonlyMap<string, WorldPackModule>;
  read: (b: Statement, mod: WorldPackModule | undefined, fail: DiagSink) => Values;
  report: (scope: Scope) => DiagSink;
  source: (value: ParsedWorldValue, fail: DiagSink) => WorldResolvedRef | undefined;
  failed: () => boolean;
  cell?: (ref: WorldResolvedRef) => boolean;
}

class Expansion {
  readonly prepared = new Map<Statement, Prepared>();
  readonly instances = new Map<string, Scope>();
  readonly charge = budget();
  readonly rows: Row[] = [];
  readonly covers: Values[] = [];
  readonly names = new Set<string>();
  readonly centers: Centers = new Map();
  readonly origins = new Map<SourceSpan, Scope>();
  readonly declared = new Map<Statement, Scope>();
  constructor(readonly reader: Reader) {}

  /** Swaps a row that names a source for the terrain it declares, before any check of it. */
  declare(b: Statement, root: Scope): Statement {
    const { source, priority, ...inline } = b.fields;
    if (b.kind !== 'terrain' || !source) return b;
    const fail = this.reader.report(root);
    const mixed = Object.values(inline)[0] ?? b.body?.[0];
    if (mixed)
      fail(
        'world.mixed-terrain',
        `Terrain "${b.name}" names a source and also defines itself.`,
        mixed.span,
        'Beside source write only priority.',
      );
    const ref = this.reader.source(source.value, fail);
    if (!ref) return b;
    const module = this.reader.packs.get(ref.packPath)!;
    const terrain = module.exports.find((e) => e.name === ref.name)!.terrain!;
    const fields = { ...terrain.fields, ...(priority && { priority }) };
    const block = { ...terrain, name: b.name, fields, span: b.span };
    const at = (path: string, span: SourceSpan) =>
      `${path}:${span.start.line}:${span.start.column}`;
    const label = `${b.name} at ${at(root.path, b.span)} from ${ref.alias}.${ref.name} at ${at(ref.packPath, terrain.span)}`;
    const spans = new Set([b.span, ...(priority ? [priority.span, priority.value.span] : [])]);
    this.declared.set(block, { ...root, path: ref.packPath, module, use: { label, spans } });
    return block;
  }

  prepare(b: Statement, scope: Scope, fail: DiagSink) {
    const values = this.reader.read(b, scope.module, fail);
    const entry: Prepared = { values, body: b.body };
    if (b.kind === 'district' && values.use) {
      const ref = values.use as WorldResolvedRef;
      entry.module = this.reader.packs.get(ref.packPath)!;
      entry.body = entry.module.exports.find((e) => e.name === ref.name)?.district;
      if (!entry.body)
        fail(
          'world.pack-missing-export',
          'Missing district definition.',
          b.span,
          'Reference a district export.',
        );
    }
    this.prepared.set(b, entry);
    return entry;
  }

  instance(b: Statement, entry: Prepared, scope: Scope, depth: number, fail: DiagSink) {
    const name = nameOf(scope, b);
    const frame = compose(scope.frame, entry.values);
    if (this.instances.has(name))
      fail(
        'world.duplicate-block',
        `Duplicate instance "${name}".`,
        b.span,
        'Rename the instance.',
      );
    if (depth >= limits.maxImportDepth)
      fail(
        'world.expansion-budget',
        'District nesting exceeds the import depth.',
        b.span,
        'Reduce nesting.',
      );
    if (![frame.x, frame.y, frame.z].every(Number.isSafeInteger))
      fail('world.out-of-range', 'Unsafe district origin.', b.span, 'Use smaller coordinates.');
    if (this.reader.failed()) return;
    const child = {
      terrain: scope.terrain,
      chain: scope.chain + b.name + '.',
      path: entry.module!.path,
      frame,
      module: entry.module,
      use: scope.use,
    };
    this.instances.set(name, child);
    this.check(entry.body!, child, depth + 1);
  }

  check(body: readonly Statement[], outer: Scope, depth: number) {
    for (const b of body) {
      const scope = this.declared.get(b) ?? outer;
      const fail = this.reader.report(scope);
      const entry = this.prepared.get(b) ?? this.prepare(b, scope, fail);
      if (this.reader.failed()) return;
      this.charge(b, entry.values, scope, fail);
      if (this.reader.failed()) return;
      if (b.kind === 'terrain' && b.body) {
        if (entry.values.priority !== undefined && b.body.some((c) => c.kind === 'district'))
          fail(
            'world.invalid-terrain',
            'A district needs the domain terrain.',
            b.span,
            'Move it to the domain.',
          );
        this.check(
          b.body,
          { ...scope, terrain: { name: b.name, size: entry.values.size as Extent } },
          depth,
        );
      } else if (b.kind === 'district') this.instance(b, entry, scope, depth, fail);
      if (this.reader.failed()) return;
    }
  }

  origin(scope: Scope, b: Pick<Statement, 'span'>) {
    // A district or source body is shared by its uses, so each use has spans of its own.
    const shared = scope.chain || (scope.use && !scope.use.spans.has(b.span));
    const span = shared ? { ...b.span } : b.span;
    if (scope.chain || scope.use) this.origins.set(span, scope);
    return span;
  }

  terrain(body: readonly Statement[], scope: Scope, values: Values) {
    const children = new Map<string, Volume>();
    const rivers: Values[] = [];
    this.expand(body, scope, children, rivers);
    if (rivers.length) values.rivers = rivers;
    if (children.size) values.volumes = [...children.values()];
  }

  expand(
    body: readonly Statement[],
    outer: Scope,
    volumes: Map<string, Volume>,
    rivers: Values[] = [],
  ) {
    const covers = new Set<string>();
    for (const b of body) {
      const scope = this.declared.get(b) ?? outer;
      const fail = this.reader.report(scope);
      const entry = this.prepared.get(b)!;
      const name = nameOf(scope, b);
      if (b.kind === 'district') {
        this.expand(entry.body!, this.instances.get(name)!, volumes);
        continue;
      }
      const span = this.origin(scope, b);
      const values = { ...entry.values };
      qualify(b, scope, values, this.instances, fail);
      if (scope.chain) transform(scope.frame, b.kind, name, values, this.centers, this.reader.cell);
      if (b.kind === 'river') {
        const levels = b.fields.levels!.value;
        if (levels.kind === 'numbers')
          rivers.push({
            ...values,
            name,
            span,
            fieldSpans: levels.items.map((item) => this.origin(scope, item)),
          });
        continue;
      }
      const names = b.kind === 'volume' ? volumes : b.kind === 'cover' ? covers : this.names;
      if (names.has(name) || this.instances.has(name))
        fail('world.duplicate-block', `Duplicate name "${name}".`, span, 'Rename it.');
      if (b.kind === 'cover') {
        covers.add(name);
        this.covers.push({ ...values, span });
        continue;
      }
      if (b.kind === 'volume') {
        volumes.set(name, { name, span, values, fail });
        continue;
      }
      this.names.add(name);
      if (b.body) this.terrain(b.body, scope, values);
      this.rows.push({ block: { ...b, kind: b.kind, name, span }, values, fail });
    }
  }
}

export function normalizeWorld(blocks: readonly ParsedWorldBlock[], path: string, reader: Reader) {
  const plan = new Expansion(reader);
  const root = { path, chain: '', frame: { x: 0, y: 0, z: 0, turn: 0 } };
  const declared = blocks.map((block) => plan.declare(block, root));
  if (!reader.failed()) plan.check(declared, root, 0);
  if (!reader.failed()) plan.expand(declared, root, new Map());
  // Forward zone references resolve after all transformed centers are known.
  for (const { block, values } of plan.rows) {
    if (values.frame !== 'zone' || !Array.isArray(values.at) || !plan.origins.has(block.span))
      continue;
    const center = plan.centers.get(String(values.in));
    if (center) values.at = [values.at[0] - center[0], values.at[1] - center[1]];
  }
  return { rows: plan.rows, origins: plan.origins, covers: plan.covers };
}
