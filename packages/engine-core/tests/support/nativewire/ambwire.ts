import { bindings, transpileClass } from './godot';
import { executeWire, maskLiterals } from './source';

// Exercise the emitted section reader and its real record primitives in the audited dialect.
export function ambienceValidator(source: string) {
  const world = source.split('class AshfoxWorldWire:')[1]!.split('\tstatic func _chunks_error')[0]!;
  const ambience = source
    .split('class AshfoxAmbienceWire:')[1]!
    .replace('for key in presets:', 'for key in presets.keys():')
    .replace('plane is Array', 'isArray(plane)')
    .replace(/(\w+)\.sort_custom\(func\(a, b\): return (.+)\)/, 'order($1, (a, b) => $2)');
  const translate = (name: string, body: string) => {
    const masked = maskLiterals(body.replace(/^\t*#.*$/gm, ''));
    return masked.restore(transpileClass(name, masked.code.split('\n')));
  };
  const code = [
    translate('AshfoxWorldWire', world),
    translate('AshfoxAmbienceWire', ambience).replace(
      'function _boxes_overlap(a, b) {',
      'function _boxes_overlap(a, b) { countBox();',
    ),
  ].join('\n');
  let probes = 0;
  let boxes = 0;
  const validate = executeWire(
    code,
    {
      ...bindings,
      str: String,
      isArray: Array.isArray,
      countBox: () => boxes++,
      gd_has: (container: unknown, key: string | number) => {
        if (typeof key === 'number') {
          if (Array.isArray(container)) throw new Error('Linear adjacency lookup');
          probes++;
        }
        return bindings.gd_has(container, String(key));
      },
      order: (items: number[], less: (a: number, b: number) => boolean) =>
        items.sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0)),
    },
    'AshfoxAmbienceWire.section_error(JSON.parse(json))',
    ['slice'],
  );
  return (doc: object) => {
    probes = boxes = 0;
    return { error: validate(JSON.stringify(doc)), probes, boxes };
  };
}
