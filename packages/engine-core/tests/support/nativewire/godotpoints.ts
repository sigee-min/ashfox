import assert from 'node:assert/strict';
import { bindings, godotSchedule, transpileClass } from './godot';
import { maskLiterals } from './source';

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
  const helpers = runtime.slice(
    runtime.indexOf('\tstatic func _is_num'),
    runtime.indexOf('\tstatic func _chunks_error'),
  );
  const checks = runtime.slice(
    runtime.indexOf('\tconst LIGHT_LISTS'),
    runtime.indexOf('\tstatic func _stages_error'),
  );
  const source =
    helpers +
    checks.replace(/LIGHT_FIELDS := \{[^}]+\}/, (v) => v.replace(/\n\s*/g, ' ')) +
    runtime.slice(start, end).replace('AshfoxWorldWire.LIGHT_LISTS', 'LIGHT_LISTS') +
    activity;
  const masked = maskLiterals(source.replace(/^\t*#.*$/gm, ''));
  const code = masked.code
    .replace('id.left(id.rfind(', 'id.slice(0, id.lastIndexOf(')
    .replace('items.pop_back()', 'items.pop()')
    .replace('items.insert(i, entry)', 'items.splice(i, 0, entry)');
  return masked.restore(
    transpileClass('Pool', [...constants.map((v) => '\t' + v), ...code.split('\n')]),
  );
}

function rankWork() {
  let comparisons = 0;
  let entries = 0;
  let peak = 0;
  return {
    reset() {
      comparisons = entries = peak = 0;
    },
    compare() {
      comparisons++;
    },
    change(delta: number) {
      entries += delta;
      peak = Math.max(peak, entries);
    },
    read: () => ({ comparisons, peak }),
  };
}

export function godotPointPool(runtime: string) {
  const source = pointPoolSource(runtime)
    .replace('items.splice(i, 0, entry);', '$& work.change(1);')
    .replace('items.pop();', '$& work.change(-1);')
    .replace(/function _before\([^)]*\) \{/, '$& work.compare();');
  const work = rankWork();
  const primitives = {
    ...bindings,
    work,
    PointSchedule: godotSchedule(runtime),
    _bins: Object.create(null),
    Vector2i: (x: number, z: number) => [x, z].join(','),
    Vector3: (x: number, y: number, z: number) => [x, y, z],
    smoothstep: (lo: number, hi: number, v: number) => {
      const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
      return t * t * (3 - 2 * t);
    },
  };
  type Entry = { id: number; data: { id: string } };
  const pool = new Function(...Object.keys(primitives), source + '\nreturn Pool;')(
    ...Object.values(primitives),
  ) as {
    lights_error(state: object, fixtures: object): string;
    _index_point_sources(state: object, bins: object): void;
    _nearby(focus: object, forward: object, level: number, count: number): Entry[];
    _point_activity(entries: Entry[], budget: number): Record<number, boolean>;
  };
  return {
    index: (state: object) => {
      const error = pool.lights_error(
        state,
        JSON.parse(runtime.match(/^const FIXTURE_WEIGHTS := (.*)$/m)![1]!),
      );
      if (!error) pool._index_point_sources(state, primitives._bins);
      return error;
    },
    work: work.read,
    select: (focus: object, forward: object, level: number, count: number, budget: number) => {
      work.reset();
      const entries = pool._nearby(focus, forward, level, count);
      const active = pool._point_activity(entries, budget);
      return {
        ids: entries.map((e) => e.data.id),
        shadows: entries.filter((e) => active[e.id]).map((e) => e.data.id),
      };
    },
  };
}
