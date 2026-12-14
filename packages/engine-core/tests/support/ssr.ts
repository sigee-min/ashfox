import assert from 'node:assert/strict';
import { ambientBody, bindings, transpileClass } from './nativewire/godot';

export function checkSsrResources(ssr: string) {
  assert.match(ssr, /rd = RenderingServer.get_rendering_device\(\)\s+if rd == null:\s+return/);
  assert.match(
    ssr,
    /func _notification\(what: int\) -> void:\s+if what == NOTIFICATION_PREDELETE:\s+release\(\)/,
  );
  assert.match(
    ssr,
    /func release\(\) -> void:\s+if rd == null:\s+return\s+_release_targets\(\)\s+sync\(\[\], Vector3.ZERO\)/,
  );
  for (const id of [
    'pipeline',
    'raster',
    'shader',
    'receiver',
    'sampler',
    'repeat_sampler',
    'neutral_ripple',
    'hierarchy',
    'reflection',
    'frame',
  ]) {
    assert.ok(ssr.includes('rd.free_rid(' + id + ')\n\t\t\t' + id + ' = RID()'), id);
  }
  assert.match(
    ssr,
    /texture_get_rd_texture\(entry.ripple.get_rid\(\)\) if entry.ripple != null else depth\s+if not ripple.is_valid\(\):\s+ripple = _neutral_ripple\(\)\s+var bindings := _bindings\(receiver, \[surfaces\[entry\], depth, ripple, normals\]\)/,
  );
  assert.match(
    ssr,
    /if not ids\[i\].is_valid\(\):\s+return RID\(\)[\s\S]*?UniformSetCacheRD.get_cache/,
  );
  assert.match(
    ssr,
    /DATA_FORMAT_R16G16_SFLOAT[\s\S]*?pixels.encode_half\(0, 0.5\)\s+pixels.encode_half\(2, 0.5\)/,
  );
  assert.ok(ssr.includes('sampler = rd.sampler_create(RDSamplerState.new())'));
  assert.match(
    ssr,
    /state.mag_filter = RenderingDevice.SAMPLER_FILTER_LINEAR\s+state.min_filter = RenderingDevice.SAMPLER_FILTER_LINEAR\s+repeat_sampler = rd.sampler_create\(state\)/,
  );
  assert.match(
    ssr,
    /var has_ripple: bool = program == receiver and i == 2 and ids\[i\] != ids\[1\][\s\S]*?u.add_id\(repeat_sampler if has_ripple else sampler\)/,
  );
  assert.doesNotMatch(ssr, /params.encode_s32/);
}

// Execute emitted writes with little-endian Godot primitives and poisoned padding.
class Bytes {
  data = Buffer.alloc(0);
  resize(n: number) {
    this.data = Buffer.alloc(n, 0xff);
  }
  encode_float(offset: number, value: number) {
    this.data.writeFloatLE(value, offset);
  }
  encode_s32(offset: number, value: number) {
    this.data.writeInt32LE(value, offset);
  }
}
const floats = (values: number[]) => Buffer.from(Float32Array.from(values).buffer);
const vec = (x: number, y: number, z: number) => ({ x, y, z });
function translate(name: string, source: string) {
  return transpileClass(
    name,
    source
      .replace(
        /: (?:Packed\w+|Projection|Basis|Transform3D|MeshInstance3D|ShaderMaterial|Vector[24])(?=[, )])/g,
        '',
      )
      .replace(' as Texture2D', '')
      .replace('bounds is Array or bounds is PackedVector4Array', 'Array.isArray(bounds)')
      .replace('bounds[i] is Vector4', 'Array.isArray(bounds[i])')
      .replace('transform * vertices[i]', 'vertices[i]')
      .replace('(basis * normals[i]).normalized()', 'normals[i]')
      .split('\n'),
  );
}

function checkPlan(runtime: string) {
  const plan = runtime.split('class SsrPlan:')[1]!.split('class WaterSurface:')[0]!;
  const source = translate('Plan', plan.slice(plan.indexOf('\tconst STAGE_OFFSET')));
  const env = {
    ...bindings,
    PackedByteArray: () => new Bytes(),
    top: 4,
    iterations: 48,
    refine: 3,
  };
  const api = new Function(...Object.keys(env), source + '\nreturn Plan;')(
    ...Object.values(env),
  ) as {
    inverse_projection(projection: object): Bytes;
    parameters(projection: object, up: object): Bytes;
    set_stage(params: Bytes, stage: number): void;
    receiver_camera(projection: object, camera: object, clock: object): Bytes;
  };
  const columns = Array.from({ length: 4 }, (_, i) => [i + 0.125, i + 1, i + 2, i + 3]);
  const inverse = [...columns].reverse();
  assert.deepEqual(api.inverse_projection({ inverse: () => inverse }).data, floats(inverse.flat()));
  const params = api.parameters(columns, vec(-1, 2, 3));
  for (const stage of [0, 6]) {
    api.set_stage(params, stage);
    assert.deepEqual(
      params.data,
      Buffer.concat([
        floats([...columns.flat(), -1, 2, 3, 0]),
        Buffer.from(new Int32Array([stage, 4, 48, 3]).buffer),
      ]),
    );
  }
  const rows = [vec(0, 0, 1), vec(0, 1, 0), vec(-1, 0, 0)];
  const camera = {
    affine_inverse: () => ({ basis: { transposed: () => rows }, origin: [3, 4, 5] }),
  };
  assert.deepEqual(
    api.receiver_camera(columns, camera, vec(2, 0.5, 8)).data,
    floats([...columns.flat(), 0, 0, 1, 3, 0, 1, 0, 4, -1, 0, 0, 5, 2, 0.5, 8, 0]),
  );
}

const Mesh = {
  ARRAY_VERTEX: 0,
  ARRAY_NORMAL: 1,
  ARRAY_CUSTOM1: 2,
  ARRAY_CUSTOM2: 3,
  ARRAY_INDEX: 4,
  ARRAY_TEX_UV: 5,
  ARRAY_CUSTOM0: 6,
  ARRAY_MAX: 7,
};
function surfaceWriter(surface: string, runtime: string) {
  const constants = runtime.match(/^const ASHFOX_(?:SUB_MAX|WATER)_\w+ := [\d.]+$/gm)!;
  const methods = surface.replace(/^\tvar .+$/gm, '').split('\n#')[0]!;
  const source = translate('Surface', constants.map((c) => '\t' + c).join('\n') + '\n' + methods);
  const env = {
    ...bindings,
    Mesh,
    Vector2: { ZERO: { x: 0, y: 0 } },
    clampi: bindings.clampf,
    range: (a: number, b?: number) =>
      b === undefined ? bindings.range(a) : bindings.range(b - a).map((i) => a + i),
    PackedInt32Array: () => [],
    PackedFloat32Array: () =>
      Object.assign([] as number[], {
        resize(this: number[], n: number) {
          this.length = n;
          this.fill(NaN);
        },
        to_byte_array(this: number[]) {
          return floats(this);
        },
      }),
  };
  return new Function(
    ...Object.keys(env),
    'arrays',
    'params',
    [
      'let count=0, geometry=null, ripple=null, material, mesh, transform;',
      source,
      'const global_transform={basis:{inverse:()=>({transposed:()=>null})}};',
      'Surface._init({global_transform,mesh:{surface_get_arrays:()=>arrays}},0,{get_shader_parameter:k=>params[k]??null});',
      'return geometry;',
    ].join('\n'),
  ).bind(null, ...Object.values(env)) as (arrays: unknown[], params: object) => Buffer | null;
}

const bounds = bindings.range(40).map((i) => [i, 1, 2, 3]);
function expectedHeader(indices: number[], indexed: boolean, oc: number, zc: number) {
  const padded = (n: number, max: number) => [
    ...bounds.slice(0, n).flat(),
    ...Array(4 * (max - n)).fill(0),
  ];
  return [
    1,
    2,
    3,
    4,
    0.06,
    Number(indexed),
    indices.length,
    indices.length + 48,
    oc,
    zc,
    0,
    0,
    ...padded(oc, 32),
    ...padded(zc, 16),
    ...padded(zc, 16),
    ...indices,
  ];
}

function checkGeometry(surface: string, runtime: string) {
  const pack = surfaceWriter(surface, runtime);
  const vertices = [vec(1, 2, 3), vec(4, 5, 6), vec(7, 8, 9)];
  const normals = [vec(0, 1, 0), vec(1, 0, 0), vec(0, 0, 1)];
  const waves = bindings.range(12),
    motion = waves.map((i) => i + 12);

  const optics = {
    flow_speed: 1,
    wave_height: 2,
    uChoppiness: 3,
    toksvig_m: 4,
    ggx_roughness: 0.06,
  };
  assert.equal(pack([null, normals, waves, motion, null, null, null], optics), null);
  for (const [requested, openings, xz, y, oc, zc] of [
    [40, bounds, bounds, bounds, 32, 16],
    [5, bounds.slice(0, 2), bounds, bounds.slice(0, 1), 2, 1],
    [3, null, {}, bounds, 0, 0],
    [-1, bounds, bounds, bounds, 0, 0],
    [null, bounds, bounds, bounds, 0, 0],
    [{}, bounds, bounds, bounds, 0, 0],
    [4, [bounds[0], null], bounds, null, 1, 0],
  ] as const) {
    const indexed = oc > 0;
    const indices = indexed ? [2, 1, 0, 0, 1, 2] : [0, 1, 2];
    const uv = indexed ? vertices : null;
    const sky = indexed ? [0.1, 0.2, 0.3] : null;
    const actual = pack([vertices, normals, waves, motion, indexed ? indices : null, uv, sky], {
      ...optics,
      sub_opening_count: requested,
      sub_zone_count: requested,
      sub_openings: openings,
      sub_zones_xz: xz,
      sub_zones_y: y,
      uHasRippleMap: indexed ? 0.8 : 0.5,
      ripple_map: {},
    });
    const expected = expectedHeader(indices, indexed, oc, zc);
    vertices.forEach((v, i) =>
      expected.push(
        ...Object.values(v),
        uv?.[i]?.x ?? 0,
        ...Object.values(normals[i]!),
        uv?.[i]?.y ?? 0,
        ...waves.slice(i * 4, i * 4 + 4),
        ...motion.slice(i * 4, i * 4 + 4),
      ),
    );
    assert.deepEqual(actual, floats([...expected, ...(sky ?? [-1, -1, -1])]));
  }
}

export function checkSsrPacking(runtime: string, emitted: (key: string) => string) {
  checkPlan(runtime);
  const water = emitted('WATER_SHADER');
  const surface = runtime.split('class WaterSurface:')[1]!.split('\nclass ')[0]!;
  const helper = transpileClass('Surface', ambientBody(surface, '_water_float').split('\n'));
  const readFloat = new Function(
    'material',
    ...Object.keys(bindings),
    helper + '\nreturn Surface._water_float;',
  );
  const uniforms = [...surface.matchAll(/_water_float\("(\w+)", (ASHFOX_WATER_\w+)\)/g)];
  assert.deepEqual(
    uniforms.map((m) => m[1]),
    ['flow_speed', 'wave_height', 'uChoppiness', 'toksvig_m', 'ggx_roughness'],
  );
  for (const [, name, key] of uniforms) {
    assert.match(water, new RegExp('uniform float ' + name + '[^;]*= ' + key + ';'));
    const fallback = Number(emitted(key!));
    assert.ok(fallback > 0);
    assert.equal(Number(water.split('#define ' + key + ' ')[1]!.split('\n')[0]), fallback);
    for (const value of [null, 0, 0.25]) {
      const read = readFloat({ get_shader_parameter: () => value }, ...Object.values(bindings));
      assert.equal(read(name, fallback), value ?? fallback);
    }
  }

  assert.doesNotMatch(surface, /\.slice\(|\.append/);
  assert.equal(surface.match(/values.resize/g)?.length, 1);
  checkGeometry(surface, runtime);
}
