import { ambientBody, bindings, transpileClass } from './godot';
import { maskLiterals } from './source';

const vec = (x: number, y: number) => ({ x, y });
type V = ReturnType<typeof vec>;
const sub = (a: V, b: V) => vec(a.x - b.x, a.y - b.y);
class Rect {
  readonly end: V;
  constructor(
    readonly position: V,
    readonly size: V,
  ) {
    this.end = vec(position.x + size.x, position.y + size.y);
  }
  has_area() {
    return this.size.x > 0 && this.size.y > 0;
  }
  intersection(other: Rect) {
    const x = Math.max(this.position.x, other.position.x);
    const y = Math.max(this.position.y, other.position.y);
    return new Rect(
      vec(x, y),
      vec(Math.min(this.end.x, other.end.x) - x, Math.min(this.end.y, other.end.y) - y),
    );
  }
  grow(n: number) {
    return new Rect(sub(this.position, vec(n, n)), vec(this.size.x + 2 * n, this.size.y + 2 * n));
  }
  toString() {
    return JSON.stringify(this);
  }
}

class Pixels {
  readonly data = new Uint32Array(64 * 64);
  writes = 0;
  set_pixel(x: number, y: number, value: number) {
    this.data[y * 64 + x] = value;
    this.writes++;
  }
  get_region(rect: Rect) {
    return Array.from({ length: rect.size.y }, (_, i) => {
      const start = (rect.position.y + i) * 64 + rect.position.x;
      return this.data.slice(start, start + rect.size.x);
    });
  }
  blit_rect(rows: Uint32Array[], rect: Rect, pos: V) {
    for (let i = 0; i < rect.size.y; i++) this.data.set(rows[i]!, (pos.y + i) * 64 + pos.x);
  }
}

// Execute the emitted window update. Adapt only Godot containers, value types and image operations.
function rainSource(runtime: string) {
  const methods = [
    '_shelter_grid',
    '_column_height',
    '_column_slope',
    '_invalidate_columns',
    '_column_slot',
    '_read_columns',
    '_column_bounds',
    '_column_pixel',
    '_pack_columns',
    '_exposed_columns',
    '_refresh_columns',
    '_sync_columns',
  ];
  const body = methods
    .map((name) => ambientBody(runtime, name))
    .join('\n')
    .replace(/^\t*#.*$/gm, '')
    .replace('regions.clear()', 'regions.length = 0')
    .replaceAll('regions.append(', 'gd_append(regions, ')
    .replace('for slot in _column_extremes:', 'for slot in _column_extremes.keys():')
    .replace('_column_extremes.erase(slot)', 'erase(_column_extremes,slot)')
    .replace('for changed in _column_changes:', 'for changed in Object.values(_column_changes):')
    .replace('_column_changes[region] = true', '_column_changes[region] = region')
    .replace('_column_changes.clear()', '_column_changes = {}')
    .replace('bounds != _column_range', '!equal(bounds, _column_range)')
    .replace('previous != window', '!equal(previous,window)')
    .replace(/overlap.position - (\w+).position/g, 'sub(overlap.position,$1.position)')
    .replace('origin == _column_origin', 'equal(origin,_column_origin)')
    .replace(
      '(Vector2(eye.x, eye.z) / COLUMN_STEP).floor() * COLUMN_STEP - Vector2.ONE * COLUMN_SPAN * 0.5',
      'originOf(eye,COLUMN_STEP,COLUMN_SPAN)',
    )
    .replace(
      'Vector2i(origin / COLUMN_STEP)',
      'Vector2i(origin.x/COLUMN_STEP, origin.y/COLUMN_STEP)',
    )
    .replace(
      '_column_heights.resize(COLUMN_RES * COLUMN_RES)',
      '_column_heights = new Float32Array(COLUMN_RES * COLUMN_RES)',
    );
  const masked = maskLiterals(body);
  const constants = runtime.match(/^\tconst COLUMN_(?:RES|SPAN|STEP|SLOPE) := .+$/gm)!;
  return masked.restore(transpileClass('Rain', [...constants, ...masked.code.split('\n')]));
}

const rainPrimitives = {
  ...bindings,
  INF: Infinity,
  minf: Math.min,
  sub,
  range: (start: number, end: number) => Array.from({ length: end - start }, (_, i) => i + start),
  posmod: (a: number, b: number) => ((a % b) + b) % b,
  Vector2: vec,
  Vector2i: Object.assign(vec, { ZERO: vec(0, 0) }),
  Rect2i: (x: number | V, y: number | V, w: number, h: number) =>
    typeof x === 'number' ? new Rect(vec(x, Number(y)), vec(w, h)) : new Rect(x, y as V),
  equal: (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b),
  originOf: ({ x, z }: { x: number; z: number }, step: number, span: number) =>
    vec(Math.floor(x / step) * step - span / 2, Math.floor(z / step) * step - span / 2),
  Color8: (r: number, g: number, b: number, a: number) => (r << 24) | (g << 16) | (b << 8) | a,
};

export function rainGrid(runtime: string, sample: (x: number, z: number) => number | null) {
  const pixels = new Pixels();
  const grids: Record<string, object> = {};
  const metadata: Record<string, object> = {};
  let reads = 0,
    uploads = 0;
  const upload = () => {
    uploads++;
    return { update: upload };
  };
  const inputs = {
    ...rainPrimitives,
    Image: { create: () => pixels },
    ImageTexture: { create_from_image: upload },
    _columns: null,
    _column_pixels: null,
    _column_heights: null,
    _column_changes: {},
    _column_regions: [],
    _column_extremes: {},
    _column_window: new Rect(vec(0, 0), vec(0, 0)),
    _column_range: vec(0, 0),
    _column_origin: vec(0, 0),
    _shelter_grids: grids,
    _find_chunk_meta: (x: number, z: number) => metadata[x + '_' + z] ?? {},
    _build_chunk_shelter_grid: (boxes: object[]) => boxes[0] ?? {},
    _sample_surface_height: (x: number, z: number) => {
      reads++;
      return sample(x, z);
    },
    erase: (dict: Record<number, number>, key: number) => delete dict[key],
    manifest: { size: 128, chunkSize: 8, heightMin: -8, heightMax: 8 },
  };
  const instance = new Function(...Object.keys(inputs), rainSource(runtime) + '\nreturn Rain;')(
    ...Object.values(inputs),
  );
  return {
    grids,
    metadata,
    invalidate: (cx: number, cz: number) => instance._invalidate_columns(cx, cz),
    sync(x: number, z: number) {
      reads = uploads = pixels.writes = 0;
      instance._sync_columns({ x, z });
      return { reads, uploads, writes: pixels.writes, data: pixels.data.slice() };
    },
  };
}
