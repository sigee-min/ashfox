import assert from 'node:assert/strict';
import { bindings, transpileClass } from './godot';
import { maskLiterals } from './source';

// Run the generated metadata predicates without loading native mesh resources.
export function godotBake(
  runtime: string,
  decode: (src: Uint8Array, count: number, stride: number) => Uint8Array,
) {
  const methods = [
    '_meshopt_block_size',
    '_meshopt_min_bytes',
    '_compressed_view',
    '_index',
    '_attribute_layout',
    '_mesh_streams',
    '_child_slots',
    '_take_slot',
  ];
  const lines = methods.map((name) => {
    return emittedMethod(runtime, name);
  });
  const masked = maskLiterals(
    lines
      .join('\n')
      .replace('named.pop_back()', 'named.pop()')
      .replace(
        'range(parent.get_child_count() - 1, -1, -1)',
        'reverseIndices(parent.get_child_count())',
      ),
  );
  const limit = runtime.match(/^\tconst MAX_VIEW_BYTES := \d+$/m);
  assert.ok(limit);
  const source = masked.restore(transpileClass('Bake', [limit[0], ...masked.code.split('\n')]));
  const primitives = {
    ...bindings,
    str: String,
    gd_size: (v: unknown) => (v instanceof Uint8Array ? v.length : bindings.gd_size(v)),
    PackedByteArray: () => new Uint8Array(),
    decode_meshopt_attributes_v0: decode,
    mini: Math.min,
    reverseIndices: (count: number) => bindings.range(count).reverse(),
    AshfoxWorldWire: { _whole: (n: number, lo: number) => Number.isSafeInteger(n) && n >= lo },
  };
  type Dict = Record<string, unknown>;
  return new Function(...Object.keys(primitives), source + '\nreturn Bake;')(
    ...Object.values(primitives),
  ) as {
    _compressed_view(
      mo: Dict,
      layout: Dict,
      data: Uint8Array,
      views: Dict,
      index: number,
    ): Uint8Array;
    _mesh_streams(prims: Dict[], count: number): Dict;
    _attribute_layout(acc: Dict, bv: Dict, components: number, expected: number): Dict;
    _child_slots(parent: Dict): Dict;
    _take_slot(slots: Dict, used: Dict, name: string, index: number, count: number): number;
  };
}

function emittedMethod(runtime: string, name: string) {
  const start = runtime.indexOf('\tstatic func ' + name + '(');
  assert.ok(start >= 0, name);
  return runtime.slice(start, runtime.indexOf('\n\n', start));
}
export function godotBatVersion(runtime: string, errors: string[]) {
  const masked = maskLiterals(emittedMethod(runtime, '_valid_bat_version'));
  const source = masked.restore(transpileClass('Life', masked.code.split('\n')));
  const primitives = {
    ...bindings,
    str: String,
    AshfoxWorldWire: { _whole: (n: number, lo: number) => Number.isSafeInteger(n) && n >= lo },
    AshfoxGameWire: { GAME_LIMITS: { crowdBatVersion: 2 } },
    push_error: (message: string) => errors.push(message),
  };
  return new Function(...Object.keys(primitives), source + '\nreturn Life;')(
    ...Object.values(primitives),
  ) as { _valid_bat_version(path: string, version: number): boolean };
}
