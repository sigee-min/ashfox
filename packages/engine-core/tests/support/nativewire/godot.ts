import assert from 'node:assert/strict';
import { executeWire, maskLiterals, type ManifestValidator } from './source';

const kindOf = (v: unknown): string => {
  if (Array.isArray(v)) return 'TYPE_ARRAY';
  if (v === null) return 'TYPE_NIL';
  if (typeof v === 'object') return 'TYPE_DICTIONARY';
  if (typeof v === 'number') return 'TYPE_FLOAT'; // JSON.parse_string returns floating-point numbers.
  if (typeof v === 'string') return 'TYPE_STRING';
  if (typeof v === 'boolean') return 'TYPE_BOOL';
  throw new Error(`Unsupported Godot Variant: ${String(v)}`);
};

const dictionary = (v: unknown): Record<string, unknown> => {
  assert.equal(kindOf(v), 'TYPE_DICTIONARY');
  return v as Record<string, unknown>;
};

const size = (v: unknown): number => {
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  return Object.keys(dictionary(v)).length;
};

const format = (template: string, value: unknown): string => {
  const args = Array.isArray(value) ? value.slice() : [value];
  const result = template.replace(/%[sd]/g, (placeholder) => {
    assert.ok(args.length, `Missing format argument: ${template}`);
    const v: unknown = args.shift();
    return placeholder === '%d' ? String(Math.trunc(Number(v))) : String(v);
  });
  assert.equal(args.length, 0, `Unused format arguments: ${template}`);
  return result;
};

// The GDScript Variant/container operations below are language primitives, not wire rules.
const bindings = {
  ...Object.fromEntries(
    ['INT', 'FLOAT', 'ARRAY', 'DICTIONARY', 'STRING', 'BOOL'].map((k) => [
      `TYPE_${k}`,
      `TYPE_${k}`,
    ]),
  ),
  gdType: kindOf,
  gdDict: () => Object.create(null),
  float: Number,
  int: (v: number) => Math.trunc(v),
  bool: Boolean,
  is_finite: Number.isFinite,
  floorf: Math.floor,
  roundf: (v: number) => Math.sign(v) * Math.round(Math.abs(v)),
  gd_append: (v: unknown[], item: unknown) => {
    v.push(item);
  },
  absf: Math.abs,
  gd_size: size,
  gd_is_empty: (v: unknown) => size(v) === 0,
  gd_keys: (v: unknown) => Object.keys(dictionary(v)),
  gd_has: (v: unknown, key: string) =>
    Array.isArray(v) ? v.includes(key) : Object.hasOwn(dictionary(v), key),
  gd_get: (v: unknown, key: string, fallback: unknown = null) =>
    Object.hasOwn(dictionary(v), key) ? dictionary(v)[key] : fallback,
  range: (n: number) => Array.from({ length: n }, (_, i) => i),
  gd_format: format,
};

const gdExpression = (input: string): string => {
  let s = input
    .replace(/\btypeof\(/g, 'gdType(')
    .replace(/\band\b/g, '&&')
    .replace(/\bor\b/g, '||')
    .replace(/\bnot\s+/g, '!')
    .replace(/(?<![=!])==(?![=])/g, '===')
    .replace(/!=(?!=)/g, '!==')
    .replace(/(__literal\d+) % (\[(?:[^\[\]]|\[[^\[\]]*\])*\]|\w+)/g, 'gd_format($1, $2)')
    .replace(
      /(String\([^()]+\)|\w+(?:\.\w+|\[[^\[\]]+\])*)\.(size|is_empty|keys|has|get|append)\(([^()]*)\)/g,
      (_, receiver: string, method: string, args: string) =>
        `gd_${method}(${receiver}${args ? `, ${args}` : ''})`,
    );
  s = s.replace(/\{\}/g, 'gdDict()');
  const ternary = /^(.*?) if (.*?) else (.*)$/.exec(s);
  if (ternary) s = `(${ternary[2]} ? ${ternary[1]} : ${ternary[3]})`;
  return s;
};

const argsOf = (parameters: string): string =>
  parameters
    .split(',')
    .filter(Boolean)
    .map((arg) => {
      const match =
        /^\s*(\w+)(?:: (?:Array|Dictionary|Variant|String|int|float|bool|Vector3|AABB|Image|RegEx))?\s*$/.exec(
          arg,
        );
      assert.ok(match, `Unsupported GDScript parameter: ${arg}`);
      return match[1];
    })
    .join(', ');

interface Statement {
  readonly js: string;
  readonly close?: string;
  readonly member?: string;
}

const gdStatement = (line: string): Statement => {
  const method =
    /^(?:static )?func (\w+)\((.*)\) -> (?:bool|String|int|void|float|Array|Dictionary):$/.exec(
      line,
    );
  if (method)
    return { js: `function ${method[1]}(${argsOf(method[2]!)}) {`, close: '}', member: method[1] };
  const constant = /^const (\w+) := (.+)$/.exec(line);
  if (constant) return { js: `const ${constant[1]} = ${gdExpression(constant[2]!)}` };
  const variable =
    /^var (\w+)(?:: (?:Array|Dictionary|String|int|float|bool|Vector2i|Vector3|AABB|Image|RegEx|Variant))?\s*(?::=|=) (.+)$/.exec(
      line,
    );
  if (variable) return { js: `let ${variable[1]} = ${gdExpression(variable[2]!)}` };
  const branch = /^if (.+):$/.exec(line);
  if (branch) return { js: `if (${gdExpression(branch[1]!)}) {`, close: '}' };
  if (line === 'else:') return { js: 'else {', close: '}' };
  if (line.startsWith('elif '))
    return { js: 'else if (' + gdExpression(line.slice(5, -1)) + ') {', close: '}' };
  const loop = /^for (\w+) in (.+):$/.exec(line);
  if (loop) return { js: `for (const ${loop[1]} of ${gdExpression(loop[2]!)}) {`, close: '}' };
  const match = /^match (.+):$/.exec(line);
  if (match) return { js: `switch (${gdExpression(match[1]!)}) {`, close: '}' };
  if (/^__literal\d+:$/.test(line)) return { js: `case ${line.slice(0, -1)}: {`, close: '}' };
  if (line.startsWith('return ')) return { js: `return ${gdExpression(line.slice(7))}` };
  if (line === 'break' || line === 'return') return { js: line };
  if (/^while .+:$/.test(line))
    return { js: `while (${gdExpression(line.slice(6, -1))}) {`, close: '}' };
  if (
    /^(?:regex\.compile|_pack_ambient|image\.set_pixel|gd_append|_vfx_bins\[cell\]\.append)\(/.test(
      line,
    ) ||
    line.startsWith('_insert_rank(') ||
    line.startsWith('order(') ||
    /^\w+\.(?:resize|fill|sort_custom|splice|pop)\(/.test(line) ||
    /^\w+(?:\.\w+)?(?:\[[^\]]+\])? [|&+-]?= /.test(line)
  )
    return { js: gdExpression(line) };
  if (line === 'continue') return { js: line };
  if (/^\w+(?:\[\w+\])?\.append\(.+\)$/.test(line)) return { js: gdExpression(line) };
  throw new Error(`Unsupported GDScript statement: ${line}`);
};

const transpileClass = (name: string, lines: readonly string[]): string => {
  const output = [`const ${name} = (() => {`];
  const members: string[] = [];
  const stack: string[] = [''];
  for (const raw of lines) {
    const indent = /^\t*/.exec(raw)![0].length;
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    while (stack.length > indent) output.push(stack.pop()!);
    assert.equal(stack.length, indent, `Unsupported GDScript indentation: ${raw}`);
    const statement = gdStatement(line);
    output.push(statement.js + (statement.close ? '' : ';'));
    if (statement.close) stack.push(statement.close);
    if (statement.member) members.push(statement.member);
  }
  while (stack.length > 1) output.push(stack.pop()!);
  output.push(`return { ${members.join(', ')} }; })();`);
  return output.join('\n');
};

export const godotValidator = (
  source: string,
  inspect: (doc: unknown) => void = () => {},
): ManifestValidator => {
  // The game dialect uses the shared record primitives; native tests cover world ingestion.
  const gameSource = source
    .replace(/\n\tstatic func _chunks_error[\s\S]*?(?=\nclass AshfoxGameWire:)/, '')
    .split('\nclass AshfoxAmbienceWire:')[0]!;
  const masked = maskLiterals(gameSource.replace(/^\t*#.*$/gm, ''));
  const parts = masked.code.split(/^class (\w+):$/m);
  assert.equal(parts.length, 5, 'Expected the two emitted Godot wire classes');
  assert.equal(parts[0]!.trim(), '');
  const translated = [
    transpileClass(parts[1]!, parts[2]!.split('\n')),
    transpileClass(parts[3]!, parts[4]!.split('\n')),
  ].join('\n');
  return executeWire(
    masked.restore(translated),
    { ...bindings, inspect },
    `(() => {
      const doc = JSON.parse(json);
      const error = AshfoxGameWire.manifest_error(doc);
      inspect(doc);
      return error;
    })()`,
    [],
  );
};

// Execute the emitted pure schedule, translating only Variant operations and vector arithmetic.
export function godotSchedule(runtime: string) {
  const start = runtime.indexOf('class PointSchedule:');
  const end = runtime.indexOf('class AshfoxWorldBatch:', start);
  assert.ok(start > 0 && end > start);
  const constants = runtime.match(/^const (?:FACE_NEAR|FACE_AGE|FADE_FRAMES|FACE_COUNT) := .*$/gm)!;
  const masked = maskLiterals(
    runtime
      .slice(start, end)
      .split('\n')
      .slice(1)
      .join('\n')
      .replace(/bounds\.(position|end) - position/g, 'subtract(bounds.$1, position)')
      .replace('low.max(-high).max(Vector3.ZERO)', 'nearestVector(low,high)')
      .replace('cubes.values()', 'Object.values(cubes)')
      .replace('cubes.keys()', 'ids(cubes)')
      .replace('since.resize(FACE_COUNT)', 'since.length = FACE_COUNT')
      .replace('pending.pop_at(index)', 'pending.splice(index,1)[0]')
      .replace('pending.sort_custom(_older)', 'order(pending, _older)'),
  );
  const source = masked.restore(
    transpileClass('PointSchedule', [
      ...constants.map((v) => '\t' + v),
      ...masked.code.split('\n'),
    ]),
  );
  const primitives = {
    ...bindings,
    ids: (v: object) => Object.keys(v).map(Number),
    maxi: Math.max,
    maxf: Math.max,
    clampf: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi)),
    subtract: (a: number[], b: number[]) => a.map((v, i) => v - b[i]!),
    nearestVector: (a: number[], b: number[]) => a.map((v, i) => Math.max(v, -b[i]!, 0)),
    order: (items: unknown[], less: (a: unknown, b: unknown) => boolean) =>
      items.sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0)),
  };
  type Bounds = { position: number[]; end: number[] };
  return new Function(...Object.keys(primitives), source + '\nreturn PointSchedule;')(
    ...Object.values(primitives),
  ) as {
    face_mask(pos: number[], radius: number, box: Bounds): number;
    activate(id: number, pos: number[], radius: number, frame: number): void;
    invalidate(bounds: Bounds, frame: number): void;
    plan(frame: number, budget: number): { light: number; face: number }[];
    complete(job: { light: number; face: number }, frame: number): void;
    fade(id: number, frame: number): number;
  };
}

/** Execute the generated budget through the same GDScript subset as the shadow scheduler. */
export function godotParticleBudget(runtime: string) {
  const block = /^class ParticleBudget:\n([\s\S]*?)^class /m.exec(runtime);
  assert.ok(block);
  const source = transpileClass('ParticleBudget', block[1]!.split('\n'));
  const primitives = {
    ...bindings,
    mini: Math.min,
    roundi: Math.round,
    floori: Math.floor,
    clampi: (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n)),
  };
  return new Function(...Object.keys(primitives), source + '\nreturn ParticleBudget;')(
    ...Object.values(primitives),
  ) as {
    reserve(tier: object, intensity: number, rain: boolean): [number, number, number, number];
    allocate(demand: number[], remaining: number, draws: number): number[];
  };
}

const ambientBody = (source: string, name: string) => {
  const start = source.indexOf('func ' + name + '(');
  assert.ok(start >= 0, name);
  return '\t' + source.slice(start, source.indexOf('\n\n', start));
};

// Execute the emitted validator, index, texture packing and selection at the camera origin.
function ambientSource(runtime: string) {
  const helpers = runtime.slice(
    runtime.indexOf('\tstatic func _is_num'),
    runtime.indexOf('\tstatic func _chunks_error'),
  );
  const body = [
    helpers,
    ambientBody(runtime, '_ambient_error'),
    ambientBody(runtime, '_index_ambient'),
    ambientBody(runtime, '_retired_ambient'),
    ambientBody(runtime, '_pack_ambient'),
    ambientBody(runtime, '_consider_ambient'),
  ]
    .join('\n')
    .replace('for key in presets:', 'for key in presets.keys():')
    .replace('manifest.get("worldState", {}).get("life", {})', 'manifest.worldState.life')
    .replace(/(item.position|Vector3.ZERO|256) if point else ([\w.]+)/g, '(point ? $1 : $2)')
    .replace(
      'Vector3.ONE * float(item.get("radius", 0.22))',
      'uniformSpan(item.get("radius", 0.22))',
    )
    .replace('_vfx_position(item.max) - pos', 'subtract(_vfx_position(item.max),pos)')
    .replace(/var values := \[[\s\S]*?\n\t\t\]/, (value) => value.replace(/\n\s*/g, ' '))
    .replace('PARTICLE_SHAPES.find(', 'PARTICLE_SHAPES.indexOf(')
    .replace('group.rows.append(', 'gd_append(group.rows, ');
  const masked = maskLiterals(body.replace(/^\t*#.*$/gm, ''));
  return masked.restore(transpileClass('Ambient', masked.code.split('\n')));
}

const vector = (x: number, y: number, z: number) => ({ x, y, z });
type Vec = ReturnType<typeof vector>;
const ambientPrimitives = {
  ...bindings,
  gd_get: (v: unknown, key: string, fallback: unknown) => dictionary(v)[key] ?? fallback,
  range: (a: number, b?: number) =>
    Array.from({ length: b === undefined ? a : b - a }, (_, i) => i + (b === undefined ? 0 : a)),
  mini: Math.min,
  maxi: Math.max,
  maxf: Math.max,
  ceili: Math.ceil,
  roundi: Math.round,
  sqrt: Math.sqrt,
  clampf: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
  clampi: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
  RegEx: {
    new: () => {
      let compiled: RegExp;
      return {
        compile: (source: string) => {
          compiled = new RegExp(source);
        },
        search: (seed: string) => compiled.exec(seed),
      };
    },
  },
  Vector2: Array,
  Vector2i: Array,
  Vector3: Object.assign(vector, { ZERO: vector(0, 0, 0) }),
  uniformSpan: (n: number) => vector(n, n, n),
  subtract: (a: Vec, b: Vec) => vector(a.x - b.x, a.y - b.y, a.z - b.z),
  Color: (...channels: unknown[]) => Object.assign(channels, { srgb_to_linear: () => ({}) }),
  AABB: (position: Vec, span: Vec) => ({
    position,
    end: vector(position.x + span.x, position.y + span.y, position.z + span.z),
  }),
  _vfx_position: ([x, y, z]: [number, number, number]) => vector(x, y, z),
  _vfx_cell: () => ({ x: 0, y: 0 }),
  _vfx_hash: () => 0,
  smoothstep: () => 0,
  ImageTexture: { create_from_image: () => ({}) },
};

export function godotAmbient(runtime: string, life: object, weather: string) {
  const constants = Object.fromEntries(
    [
      ...runtime.matchAll(
        /^\s*const (AMBIENT_RULES|AMBIENT_PRESET|AMBIENT_EMITTER|PARTICLE_SHAPES|PARTICLE_FADE|PARTICLE_WIND) := (.+)$/gm,
      ),
    ].map(([, key, value]) => [key, JSON.parse(value!)]),
  );
  const pixels: number[][] = [];
  const bins: Record<string, object[]> = {};
  const inputs = {
    ...ambientPrimitives,
    ...constants,
    AshfoxWorldWire: constants,
    manifest: { worldState: { life } },
    active_weather: weather,
    _vfx_presets: {},
    _vfx_quad: {},
    _vfx_texture: null,
    _vfx_bins: bins,
    _vfx_large: [],
    _tier: { ambientLit: true, ambientDistanceM: 96 },
    Image: {
      create: () => ({
        set_pixel: (x: number, y: number, c: number[]) => {
          pixels[y * 1024 + x] = c;
        },
      }),
    },
  };
  const instance = new Function(
    ...Object.keys(inputs),
    ambientSource(runtime) + '\nreturn Ambient;',
  )(...Object.values(inputs));
  const error: string = instance._ambient_error(life);
  const groups: Record<string, { rows: Vec[] }> = {};
  if (!error) {
    instance._index_ambient();
    for (const entry of Object.values(bins).flat())
      instance._consider_ambient(entry, 15, { distance_to: () => 0, clamp: () => 0 }, groups, {});
  }
  return { error, pixels, visible: Object.values(groups).flatMap((g) => g.rows.map((r) => r.x)) };
}

/** Run the generated index, bounded selection and shadow budget with Godot container primitives. */
function pointPoolSource(runtime: string) {
  const start = runtime.indexOf('\tstatic func _mount_key(');
  const end = runtime.indexOf('\tfunc _outdoor_gain(', start);
  const activity = runtime.slice(
    runtime.indexOf('\tstatic func _point_activity('),
    runtime.indexOf('\tfunc _select_lights('),
  );
  const constants = runtime.match(/^const (?:WORLD_POINT_LIGHT|FIXTURE_WEIGHTS) := .*$/gm)!;
  assert.ok(start > 0 && end > start && activity.length);
  const masked = maskLiterals(runtime.slice(start, end) + activity);
  const code = masked.code
    .replace('id.left(id.rfind(', 'id.slice(0, id.lastIndexOf(')
    .replace('items.pop_back()', 'items.pop()')
    .replace('items.insert(i, entry)', 'items.splice(i, 0, entry)');
  return masked.restore(
    transpileClass('Pool', [...constants.map((v) => '\t' + v), ...code.split('\n')]),
  );
}

export function godotPointPool(runtime: string) {
  const source = pointPoolSource(runtime);
  const primitives = {
    ...bindings,
    _bins: Object.create(null),
    floori: Math.floor,
    ceili: Math.ceil,
    maxi: Math.max,
    sqrt: Math.sqrt,
    Vector2i: (x: number, z: number) => [x, z].join(','),
    Vector3: (x: number, y: number, z: number) => [x, y, z],
    AshfoxWorldWire: {
      _is_num: Number.isFinite,
      _vec3: (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite),
    },
    smoothstep: (lo: number, hi: number, v: number) => {
      const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
      return t * t * (3 - 2 * t);
    },
  };
  type Entry = { id: number; data: { id: string } };
  const pool = new Function(...Object.keys(primitives), source + '\nreturn Pool;')(
    ...Object.values(primitives),
  ) as {
    _index_point_sources(state: object, bins: object): string;
    _nearby(focus: object, forward: object, level: number, count: number): Entry[];
    _point_activity(entries: Entry[], budget: number): Record<number, boolean>;
  };
  return {
    index: (state: object) => pool._index_point_sources(state, primitives._bins),
    select: (focus: object, forward: object, level: number, count: number, budget: number) => {
      const entries = pool._nearby(focus, forward, level, count);
      const active = pool._point_activity(entries, budget);
      return {
        ids: entries.map((e) => e.data.id),
        shadows: entries.filter((e) => active[e.id]).map((e) => e.data.id),
      };
    },
  };
}

export function godotStops(probe: string) {
  const method = probe.match(/^func _matches_stops[\s\S]*?(?=^func )/m)![0];
  const source = transpileClass(
    'Probe',
    method
      .trim()
      .split('\n')
      .map((line) => '\t' + line),
  );
  const primitives = { ...bindings, STOPS: JSON.parse(probe.match(/^const STOPS := (.*)$/m)![1]!) };
  return new Function(...Object.keys(primitives), source + '\nreturn Probe._matches_stops;')(
    ...Object.values(primitives),
  ) as (stops: unknown[]) => boolean;
}

// Run the emitted scalar and array operations with the same dialect as the point scheduler.
export function godotAmbience(runtime: string) {
  const body = runtime.split('class AmbienceMath:')[1]!.split('class AmbienceGrid:')[0]!;
  const masked = maskLiterals(
    body
      .replace('choices.sort_custom(before)', 'order(choices, before)')
      .replace('choices.resize(limit)', 'choices.length = limit'),
  );
  const source = masked.restore(transpileClass('AmbienceMath', masked.code.split('\n')));
  const primitives = {
    ...bindings,
    INF: Infinity,
    sqrt: Math.sqrt,
    exp: Math.exp,
    pow: Math.pow,
    maxi: Math.max,
    mini: Math.min,
    minf: Math.min,
    maxf: Math.max,
    clampf: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi)),
    AMBIENCE_RAIN_REGION: JSON.parse(runtime.match(/^const AMBIENCE_RAIN_REGION := (.*)$/m)![1]!),
    WORLD_AMBIENCE_TUNING: JSON.parse(runtime.match(/^const WORLD_AMBIENCE_TUNING := (.*)$/m)![1]!),
    order: (items: unknown[], less: (a: unknown, b: unknown) => boolean) =>
      items.sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0)),
  };
  return new Function(...Object.keys(primitives), source + '\nreturn AmbienceMath;')(
    ...Object.values(primitives),
  ) as {
    distance_gain(d: number, inner: number, outer: number): number;
    project(point: number[], points: number[][]): unknown;
    outdoor(openness: number | null): Record<string, number>;
    acoustic_room(room: object): object;
    rain_gate(source: object, rain: number): number;
    boundary(listener: number, emitter: number, rooms: object[]): Record<string, number>;
    alpha(dt: number, seconds: number): number;
    priority(input: object): number;
    winners<T>(choices: T[], limit: number): T[];
  };
}
