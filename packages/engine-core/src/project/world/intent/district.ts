/** Compile each statement once, check the cost of the whole expansion, then instantiate. */
import type { SourceSpan } from '../../source/contract';
import { DEFAULT_WORKSPACE_LIMITS as limits } from '../../workspace/limits';
import type { ParsedWorldBlock, WorldStatement } from './parse';
import { statementFields } from './parse';
import type { DiagSink, WorldPackModule, WorldResolvedRef } from './types';
import { fieldsForBlock } from './schema';

type Values = Record<string, unknown>;
type Statement = ParsedWorldBlock<WorldStatement>;
type Scope = {
  path: string;
  chain: string;
  terrain: string;
  frame: Frame;
  module?: WorldPackModule;
};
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
function point(frame: Frame, [x, y, z]: number[]) {
  const [u, v] = rotate(x!, z!, frame.turn);
  return [frame.x + u, frame.y + y!, frame.z + v];
}
function compose(frame: Frame, values: Values): Frame {
  const [x, y, z] = point(frame, values.origin as number[]);
  return { x: x!, y: y!, z: z!, turn: (frame.turn + Number(values.turn)) % 4 };
}

const directions = ['south', 'east', 'north', 'west'];
function transform(frame: Frame, kind: WorldStatement, v: Values) {
  const { turn, x, z } = frame;
  for (const key of ['facing', 'mount', 'outward']) {
    const index = directions.indexOf(String(v[key]));
    if (index >= 0) v[key] = directions[(index + turn) % 4];
  }
  if (Array.isArray(v.position)) v.position = point(frame, v.position);
  if (kind === 'place' && Array.isArray(v.at)) {
    v.at = point(frame, v.at);
    v.turn = (Number(v.turn ?? 0) + turn) % 4;
  }
  if (kind === 'zone' || kind === 'plaza') {
    if (Array.isArray(v.size) && turn % 2) v.size = [v.size[1], v.size[0]];
    if (Array.isArray(v.at)) {
      const [u, w] = rotate(v.at[0], v.at[1], turn);
      v.at = v.frame === 'zone' ? [u, w] : [x + u, z + w];
    } else if (kind === 'zone' && v.size) {
      v.at = [x, z];
      v.frame = 'terrain';
    }
  }
  if (kind === 'volume') transformVolume(frame, v);
}

function transformVolume(frame: Frame, v: Values) {
  const a = point(frame, v.low as number[]),
    b = point(frame, v.high as number[]);
  v.low = a.map((n, i) => Math.min(n, b[i]!));
  v.high = a.map((n, i) => Math.max(n, b[i]!));
  if (Array.isArray(v.axis_x) && Array.isArray(v.axis_z) && v.axis_x.length === v.axis_z.length) {
    const zs = v.axis_z;
    const axis = v.axis_x.map((x, i) => rotate(x, zs[i], frame.turn));
    v.axis_x = axis.map(([x]) => frame.x + x);
    v.axis_z = axis.map(([, z]) => frame.z + z);
  }
  if (Array.isArray(v.floor)) v.floor = v.floor.map((n) => n + frame.y / 2);
}

// Rotation permutes side lengths. Charge the local half-cell volume before allocating any rows.
function volumeWork(v: Values) {
  const low = v.low as number[],
    high = v.high as number[];
  const sides = high.map((n, i) => n - low[i]!);
  return sides.every((n) => n > 0) ? sides.reduce((a, b) => a * b, 1) : NaN;
}

function terrainWork(v: Values) {
  if (v.priority === undefined) return 0;
  const extent = (band: unknown) => (Array.isArray(band) ? 2 * (band[1] - band[0]) : Infinity);
  const size = v.size as number[];
  return (
    size[0]! *
    size[1]! *
    Math.min(extent(v.altitude), extent(v.depth), v.altitude || v.depth ? Infinity : 1)
  );
}

function budget() {
  let work = 0,
    records = 0,
    text = 0,
    places = 0,
    population = 0;
  return (b: Statement, values: Values, scope: Scope, fail: DiagSink) => {
    const { kind, span } = b;
    records++;
    text += span.end.offset - span.start.offset + scope.chain.length;
    if (kind === 'place') places += Number(values.count);
    if (kind === 'populate') population += Number(values.count ?? 0);
    if (kind === 'volume') work += volumeWork(values);
    if (kind === 'terrain') work += terrainWork(values);
    if (kind === 'district') work++;
    if (!Number.isSafeInteger(work) || work > 2 ** 26)
      fail(
        kind === 'volume' && !Number.isFinite(work) ? 'world.out-of-range' : 'world.volume-work',
        `Invalid bounds or excessive half-cell work at "${b.name}".`,
        span,
        'Reduce work and increase each axis from low to high.',
      );
    if (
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
      values.on = scope.terrain;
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
  failed: () => boolean;
}

class Expansion {
  readonly prepared = new Map<Statement, Prepared>();
  readonly instances = new Map<string, Scope>();
  readonly charge = budget();
  readonly rows: Row[] = [];
  readonly names = new Set<string>();
  readonly origins = new Map<SourceSpan, Scope>();
  constructor(readonly reader: Reader) {}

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
    };
    this.instances.set(name, child);
    this.check(entry.body!, child, depth + 1);
  }

  check(body: readonly Statement[], scope: Scope, depth: number) {
    const fail = this.reader.report(scope);
    for (const b of body) {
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
        this.check(b.body, { ...scope, terrain: b.name }, depth);
      } else if (b.kind === 'district') this.instance(b, entry, scope, depth, fail);
      if (this.reader.failed()) return;
    }
  }

  expand(body: readonly Statement[], scope: Scope, volumes: Map<string, Volume>) {
    const fail = this.reader.report(scope);
    for (const b of body) {
      const entry = this.prepared.get(b)!;
      const name = nameOf(scope, b);
      if (b.kind === 'district') {
        this.expand(entry.body!, this.instances.get(name)!, volumes);
        continue;
      }
      const span = scope.chain ? { ...b.span } : b.span;
      if (scope.chain) this.origins.set(span, scope);
      const values = { ...entry.values };
      qualify(b, scope, values, this.instances, fail);
      if (scope.chain) transform(scope.frame, b.kind, values);
      const names = b.kind === 'volume' ? volumes : this.names;
      if (names.has(name) || this.instances.has(name))
        fail('world.duplicate-block', `Duplicate name "${name}".`, span, 'Rename it.');
      if (b.kind === 'volume') {
        volumes.set(name, { name, span, values, fail });
        continue;
      }
      this.names.add(name);
      if (b.body) {
        const children = new Map<string, Volume>();
        this.expand(b.body, { ...scope, terrain: name }, children);
        if (children.size) values.volumes = [...children.values()];
      }
      this.rows.push({ block: { ...b, kind: b.kind, name, span }, values, fail });
    }
  }
}

export function normalizeWorld(blocks: readonly ParsedWorldBlock[], path: string, reader: Reader) {
  const plan = new Expansion(reader);
  const root = { path, chain: '', terrain: '', frame: { x: 0, y: 0, z: 0, turn: 0 } };
  plan.check(blocks, root, 0);
  if (!reader.failed()) plan.expand(blocks, root, new Map());
  return { rows: plan.rows, origins: plan.origins };
}
