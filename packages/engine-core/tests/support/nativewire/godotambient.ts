import assert from 'node:assert/strict';
import { ambientBody, bindings, godotParticleBudget, transpileClass } from './godot';
import { maskLiterals } from './source';

// Execute the emitted validator, index, texture packing, selection and range uploads.
function ambientSource(runtime: string) {
  const helpers = runtime.slice(
    runtime.indexOf('\tstatic func _is_num'),
    runtime.indexOf('\tstatic func _chunks_error'),
  );
  const body = [
    helpers,
    ambientBody(runtime, '_weather_error'),
    ambientBody(runtime, '_ambient_error'),
    ambientBody(runtime, '_ambient_rows'),
    ambientBody(runtime, '_index_ambient'),
    ambientBody(runtime, '_retired_ambient'),
    ambientBody(runtime, '_pack_ambient'),
    ...[
      '_ambient_lit',
      '_sync_ambient_quality',
      '_index_bounds',
      '_vfx_cell',
      '_ambient_streams',
      '_next_ambient',
      '_ambient_demand',
      '_ambient_fade',
      '_upload_ambient',
      '_draw_ambient',
    ].map((name) => ambientBody(runtime, name)),
  ]
    .join('\n')
    .replace(': PackedFloat32Array =', ' =')
    .replace('for key in presets:', 'for key in presets.keys():')
    .replace('manifest.get("worldState", {}).get("life", {})', 'manifest.worldState.life')
    .replace(/(item.position|Vector3.ZERO) if point else ([\w.]+)/g, '(point ? $1 : $2)')
    .replace(
      'Vector3.ONE * float(item.get("radius", AMBIENT_TUNING.pointRadiusM))',
      'uniformSpan(item.get("radius", AMBIENT_TUNING.pointRadiusM))',
    )
    .replace('_vfx_position(item.max) - pos', 'subtract(_vfx_position(item.max),pos)')
    .replace(/var values := \[[\s\S]*?\n\t\t\]/, (value) => value.replace(/\n\s*/g, ' '))
    .replace('PARTICLE_SHAPES.find(', 'PARTICLE_SHAPES.indexOf(')
    .replaceAll('_vfx_streams.clear()', '_vfx_streams.length = 0')
    .replace('group.rows.clear()', 'group.rows.length = 0')
    .replace('old.clear()', 'old.length = 0')
    .replace('group.rows.append(', 'gd_append(group.rows, ');
  const masked = maskLiterals(body.replace(/^\t*#.*$/gm, ''));
  return masked.restore(transpileClass('Ambient', masked.code.split('\n')));
}

const vector = (x: number, y: number, z: number) => ({ x, y, z });
type Vec = ReturnType<typeof vector>;
const ambientPrimitives = {
  ...bindings,
  INF: Infinity,
  range: (a: number, b?: number, step = 1) =>
    Array.from(
      { length: b === undefined ? a : (b - a) / step },
      (_, i) => i * step + (b === undefined ? 0 : a),
    ),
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
  Vector2i: (x: number, y: number) => ({ x, y, toString: () => [x, y].join(',') }),
  Vector4: (x: number, y: number, z: number, w: number) => ({ x, y, z, w }),
  Vector3: Object.assign(vector, { ZERO: vector(0, 0, 0) }),
  uniformSpan: (n: number) => vector(n, n, n),
  subtract: (a: Vec, b: Vec) => vector(a.x - b.x, a.y - b.y, a.z - b.z),
  Color: (...channels: unknown[]) => Object.assign(channels, { srgb_to_linear: () => ({}) }),
  AABB: (position: Vec, span: Vec) => ({
    position,
    size: span,
    end: vector(position.x + span.x, position.y + span.y, position.z + span.z),
  }),
  _vfx_position: ([x, y, z]: [number, number, number]) => vector(x, y, z),
  _vfx_hash: () => 0,
  smoothstep: (lo: number, hi: number, d: number) => {
    const u = bindings.clampf((d - lo) / (hi - lo), 0, 1);
    return u * u * (3 - 2 * u);
  },
};

// Observe custom-data writes in the packed array independently of mesh submissions.
function stagingBuffer(writes: number[]) {
  const data = Object.assign([] as number[], {
    resize(this: number[], size: number) {
      this.length = size;
    },
  });
  // Godot clears the entire allocation natively before packing active slots.
  data.fill = data.fill.bind(data);
  return new Proxy(data, {
    set(target, key, value) {
      const index = Number(key);
      const slot = Math.floor(index / 16);
      if (index % 16 >= 12 && writes.at(-1) !== slot) writes.push(slot);
      return Reflect.set(target, key, value);
    },
  });
}

function meshInputs() {
  let bufferUploads = 0;
  const writes: number[] = [];
  const bucket = (key: string) => ({
    multimesh: {
      instance_count: 0,
      set_instance_custom_data: (slot: number) => writes.push(slot),
      set buffer(data: number[]) {
        bufferUploads++;
        assert.equal(data.length, this.instance_count * 16);
        for (const row of groups[key]!.rows) {
          for (let i = 0; i < row.y; i++) {
            const base = (row.w + i) * 16;
            assert.equal(data[base + 12], row.x);
            assert.equal(data[base + 13], i);
          }
        }
      },
    },
  });
  const nodes: Record<string, ReturnType<typeof bucket>> = {};
  const groups: Record<string, { previous: unknown[]; rows: (Vec & { w: number })[] }> = {};
  return {
    writes,
    bufferUploads: () => bufferUploads,
    reset: () => {
      for (const key of Object.keys(nodes)) {
        delete nodes[key];
        groups[key]!.previous.length = 0;
      }
    },
    primitives: {
      PackedFloat32Array: () => stagingBuffer(writes),
      _vfx_groups: groups,
      _vfx_active: Object.create({
        clear(this: Record<string, unknown>) {
          for (const key of Object.keys(this)) delete this[key];
        },
      }),
      _vfx_budget: {},
      NO_EMITTER: {},
      NO_ROWS: [],
      _vfx_bucket: (key: string) => (nodes[key] ??= bucket(key)),
      _prepare_bucket: (node: ReturnType<typeof bucket>, count: number) => {
        if (node.multimesh.instance_count < count)
          node.multimesh.instance_count = 2 ** Math.ceil(Math.log2(count));
      },
    },
  };
}

function ambientInputs(
  runtime: string,
  life: object,
  weather: string,
  distance: number,
  weatherPresets: readonly object[],
) {
  const constants = Object.fromEntries(
    [
      ...runtime.matchAll(
        /^\s*const (WEATHER_RESPONSE_FIELDS|WEATHER_PRESET|AMBIENT_TUNING|AMBIENT_MAX_BYTES|AMBIENT_RULES|AMBIENT_PRESET|AMBIENT_EMITTER|PARTICLE_SHAPES|PARTICLE_FADE|PARTICLE_WIND) := (.+)$/gm,
      ),
    ].map(([, key, value]) => [key, JSON.parse(value!)]),
  );
  const pixels: number[][] = [];
  const images: number[][] = [];
  let uploads = 0;
  const streams: { cursor: number }[] = [];
  const mesh = meshInputs();
  const inputs = {
    ...mesh.primitives,
    ...ambientPrimitives,
    ...constants,
    AshfoxWorldWire: constants,
    manifest: { worldState: { life, weatherPresets } },
    _weather_effects: {} as Record<string, { colorStart: string }>,
    active_weather: weather,
    _vfx_presets: {},
    _vfx_quad: {},
    _vfx_texture: null,
    _vfx_entries: [],
    _vfx_bucket_presets: {},
    _vfx_stats: {},
    _vfx_bins: {},
    _vfx_streams: streams,
    ParticleBudget: godotParticleBudget(runtime),
    _tier: { ambientLit: true, ambientDistanceM: distance },
    ImageTexture: { create_from_image: () => ++uploads },
    Image: {
      create: (w: number, h: number) => {
        images.push([w, h]);
        return {
          set_pixel: (x: number, y: number, c: number[]) => {
            pixels[y * 1024 + x] = c;
          },
        };
      },
    },
  };
  return { mesh, inputs, pixels, images, streams, uploads: () => uploads };
}

export function godotAmbient(
  runtime: string,
  life: object,
  weather: string,
  limit = 16384,
  distance = 96,
  weatherPresets: readonly object[] = [],
) {
  const { mesh, inputs, pixels, images, streams, uploads } = ambientInputs(
    runtime,
    life,
    weather,
    distance,
    weatherPresets,
  );
  const instance = new Function(
    ...Object.keys(inputs),
    ambientSource(runtime) + '\nreturn Ambient;',
  )(...Object.values(inputs));
  const rows: object[] = [];
  const error: string =
    instance._weather_error(inputs.manifest.worldState) ||
    instance._ambient_error(life) ||
    instance._ambient_rows(life, rows, limit);
  if (!error) instance._index_ambient(life, rows);
  type Row = Vec & { w: number };
  type Groups = Record<string, { previous: Row[] }>;
  function frame(x: number, z: number, remaining = 65536, draws = 8, stage = 15) {
    const eye = {
      x,
      y: 0,
      z,
      clamp: (lo: Vec, hi: Vec) =>
        vector(
          bindings.clampf(x, lo.x, hi.x),
          bindings.clampf(0, lo.y, hi.y),
          bindings.clampf(z, lo.z, hi.z),
        ),
      distance_to: (v: Vec) => Math.hypot(x - v.x, v.y, z - v.z),
    };
    const groups: Groups = instance._ambient_demand(eye, stage, remaining, draws);
    const before = mesh.bufferUploads();
    mesh.writes.length = 0;
    for (const [key, group] of Object.entries(groups)) instance._draw_ambient(key, group, eye);
    return {
      bufferUploads: mesh.bufferUploads() - before,
      writes: mesh.writes.slice(),
      visits: streams.reduce((n, s) => n + s.cursor, 0),
      rows: Object.values(groups).flatMap((g) => g.previous),
    };
  }
  const visible = frame(0, 0).rows.map((r) => r.x);
  mesh.reset();
  return {
    changeDistance: (next: number) => {
      inputs._tier.ambientDistanceM = next;
      instance._sync_ambient_quality();
    },
    weatherEffects: inputs._weather_effects,
    error,
    pixels,
    images,
    uploads: uploads(),
    visible,
    frame,
  };
}
