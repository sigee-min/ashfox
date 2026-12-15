import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';
import { WORLD_BRIDGE_STYLES } from '../../project/world/contract';

type Kit = RecordEntry<'stamp_kit'>['value'];
type Slot = Kit['slots'][number];
type Pieces = Partial<Record<Slot['name'], { ref: string; repeat: Slot['repeat'] }>>;
export type StampKits = Readonly<Record<Kit['style'], Pieces>>;
const rules: Record<Slot['name'], readonly Slot['repeat'][]> = {
  deck: ['cell'],
  end: ['column', 'edge_column'],
  pier: ['column', 'edge_column'],
  cap: ['support'],
  rail: ['edge'],
  light: ['edge_support'],
  haunch: ['arc'],
  gate: ['once'],
  tower: ['once'],
};
const invalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.stamp', message }]);
};
const piecesFor = ({ file, value: { style, slots } }: RecordEntry<'stamp_kit'>) => {
  const pieces: Pieces = {};
  for (const { name, asset, design, repeat } of slots) {
    if (pieces[name] || !rules[name].includes(repeat) || (style === 'fort') !== (repeat === 'once'))
      invalid(file, 'Invalid or duplicate ' + style + ' slot ' + name);
    pieces[name] = { ref: design ? asset + '.' + design : asset, repeat };
  }
  if (style === 'fort') {
    if (!pieces.gate || !pieces.tower) invalid(file, 'Missing fort slot');
  } else if (
    !pieces.deck ||
    !pieces.end ||
    !!pieces.cap !== !!pieces.pier ||
    (pieces.light && !pieces.rail)
  ) {
    invalid(file, 'Incomplete bridge slots for ' + style);
  }
  return pieces;
};
export const resolveStampKits = (records: RecordRegistry): StampKits => {
  const kits: Partial<StampKits> = {};
  const entries = records.all('stamp_kit');
  for (const row of entries) {
    const style = row.value.style;
    if (Object.hasOwn(kits, style)) invalid(row.file, 'Duplicate stamp kit ' + style);
    Object.assign(kits, { [style]: piecesFor(row) });
  }
  for (const style of [...WORLD_BRIDGE_STYLES, 'fort'])
    if (!Object.hasOwn(kits, style)) invalid(entries[0]?.file ?? '', 'Missing stamp kit ' + style);
  return kits as StampKits;
};
export const stampAliases = (kits: StampKits) =>
  new Set(
    Object.values(kits).flatMap((slots) =>
      Object.values(slots).map((slot) => slot.ref.split('.')[0]!),
    ),
  );
