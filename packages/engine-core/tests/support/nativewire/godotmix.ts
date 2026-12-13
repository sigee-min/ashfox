import { bindings, transpileClass } from './godot';
import { maskLiterals } from './source';

function translate(name: string, body: string) {
  const masked = maskLiterals(body.replace(/^\t*#.*$/gm, ''));
  return masked.restore(transpileClass(name, masked.code.split('\n')));
}

function mixSource(runtime: string) {
  const wire = runtime.split('class AshfoxAmbienceWire:')[1]!;
  const tree = wire
    .slice(wire.indexOf('\tstatic func bounds_tree'), wire.indexOf('\tstatic func _hits_enclosure'))
    .replace(/(\w+)\.sort_custom\(func\(a, b\): return (.+)\)/, 'order($1, (a, b) => $2)');
  const math = runtime
    .split('class AmbienceMath:')[1]!
    .split('class AmbienceMix:')[0]!
    .replace('choices.remove_at(i)', 'choices.splice(i,1)')
    .replace('choices.pop_back()', 'choices.pop()')
    .replace(
      'choices.insert(choices.bsearch_custom(choice, before), choice)',
      'choices.insert(search(choices, choice, before), choice)',
    );
  const mix = runtime
    .split('class AmbienceMix:')[1]!
    .split('class AmbiencePlayer:')[0]!
    .replace(/^(\tvar \w+: Dictionary)$/gm, '$1 = {}')
    .replace('for preset in wire.presets:', 'for preset in wire.presets.keys():')
    .replace('attenuation.has(bus)', 'cached(attenuation,bus)')
    .replace('acoustics.append(', 'gd_append(acoustics, ')
    .replace(/source.get\("position", box.get\("(min|max)"\)\)/g, 'source.get("position", box.$1)')
    .replace(/vector\((low|high)\) ([+-]) Vector3.ONE \* radius/g, 'shift(vector($1), $2radius)')
    .replace(
      'p != p.clamp(vector(box.min), vector(box.max))',
      '!same(p, p.clamp(vector(box.min), vector(box.max)))',
    )
    .replace('entry.listener != p', '!same(entry.listener,p)')
    .replace('frame.eligible.call(', 'frame.eligible(')
    .replace('TIME_STAGES.find(', 'TIME_STAGES.indexOf(')
    .replace(/AmbienceMath.priority\(\{[\s\S]*?\}\)/, (value) => value.replace(/\n\s*/g, ' '));
  return [
    translate('AshfoxAmbienceWire', tree),
    translate('AmbienceMath', math),
    translate('AmbienceMix', mix),
  ]
    .join('\n')
    .replace('choices.insert(', 'insert(choices, ')
    .replace('adjacent[neighbour] = true', 'recordLink(adjacent, neighbour)')
    .replace(
      /function (before|_segment|contains|boundary|project|_leaf)\(.*?\) \{/g,
      '$& count("$1");',
    );
}

export const vector = (x: number, y: number, z: number): Vec => ({
  x,
  y,
  z,
  clamp: (lo: Vec, hi: Vec): Vec =>
    vector(
      bindings.clampf(x, lo.x, hi.x),
      bindings.clampf(y, lo.y, hi.y),
      bindings.clampf(z, lo.z, hi.z),
    ),
  distance_to: (p: Vec) => Math.hypot(x - p.x, y - p.y, z - p.z),
});
interface Vec {
  x: number;
  y: number;
  z: number;
  clamp(lo: Vec, hi: Vec): Vec;
  distance_to(p: Vec): number;
}
type Choice = { key: number; priority: number; gain: number; entry: object };
type Counters = Record<
  | 'before'
  | '_segment'
  | 'contains'
  | 'boundary'
  | 'project'
  | '_leaf'
  | 'peak'
  | 'links'
  | 'loaded',
  number
>;

function search<T>(items: T[], value: T, less: (a: T, b: T) => boolean) {
  let lo = 0,
    hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (less(items[mid]!, value)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function godotAmbience(runtime: string) {
  const counts: Counters = {
    before: 0,
    _segment: 0,
    contains: 0,
    boundary: 0,
    project: 0,
    _leaf: 0,
    peak: 0,
    links: 0,
    loaded: 0,
  };
  const primitives = {
    ...bindings,
    counts,
    count: (name: keyof Counters) => counts[name]++,
    range: (a: number, b?: number) =>
      Array.from({ length: b === undefined ? a : b - a }, (_, i) => i + (b === undefined ? 0 : a)),
    Vector3: vector,
    shift: (v: Vec, r: number) => vector(v.x + r, v.y + r, v.z + r),
    same: (a: Vec, b: Vec) => a.x === b.x && a.y === b.y && a.z === b.z,
    INF: Infinity,
    exp: Math.exp,
    pow: Math.pow,
    minf: Math.min,
    AMBIENCE_RAIN_REGION: JSON.parse(runtime.match(/^const AMBIENCE_RAIN_REGION := (.*)$/m)![1]!),
    WORLD_AMBIENCE_TUNING: JSON.parse(runtime.match(/^const WORLD_AMBIENCE_TUNING := (.*)$/m)![1]!),
    AshfoxWorldWire: {
      TIME_STAGES: JSON.parse(runtime.match(/^\s*const TIME_STAGES := (.*)$/m)![1]!),
    },
    order: (items: unknown[], less: (a: unknown, b: unknown) => boolean) =>
      items.sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0)),
    search,
    insert: (items: Choice[], index: number, choice: Choice) => {
      items.splice(index, 0, choice);
      counts.peak = Math.max(counts.peak, items.length);
    },
    recordLink: (adjacent: Record<number, boolean>, index: number) => {
      if (!Number.isInteger(index)) throw new Error('Expected integer neighbour');
      adjacent[index] = true;
      counts.loaded++;
    },
    cached: bindings.gd_has,
    gd_has: (v: unknown, key: string | number) => {
      if (typeof key === 'number') {
        if (Array.isArray(v)) throw new Error('Linear membership check');
        counts.links++;
      }
      return bindings.gd_has(v, String(key));
    },
  };
  return instantiate(runtime, primitives);
}

function instantiate(runtime: string, primitives: object) {
  return new Function(
    ...Object.keys(primitives),
    mixSource(runtime) + '\nreturn {...AmbienceMath,...AmbienceMix,counts};',
  )(...Object.values(primitives)) as Mixer;
}

interface Mixer {
  counts: Counters;
  _init(section: object, weather: object[]): void;
  rank(
    p: Vec,
    room: number,
    stage: string,
    rain: number,
    weather: string,
    limit: number,
    eligible: (key: number, sound: string) => boolean,
  ): Choice[];
  position(entry: object, p: Vec): Vec;
  room_at(p: Vec): number;
  occlusion(room: number, bus: number): Record<string, number>;
  distance_gain(d: number, inner: number, outer: number): number;
  segments(points: readonly (readonly number[])[]): object;
  project(point: readonly number[], points: readonly (readonly number[])[], tree: object): unknown;
  outdoor(openness: number | null): Record<string, number>;
  acoustic_room(room: object): object;
  rain_gate(source: object, rain: number): number;
  boundary(listener: number, emitter: number, rooms: object[]): Record<string, number>;
  alpha(dt: number, seconds: number): number;
  priority(input: object): number;
  offer(
    choices: { key: number }[],
    choice: { key: number; priority: number; entry: { bed: boolean } },
    limit: number,
  ): void;
}
