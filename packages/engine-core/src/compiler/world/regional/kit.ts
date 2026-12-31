/** The props that a zone's dressing sets: their measures, and whether a footprint is free. */
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldContentRef } from '../../../project/world/intent';
import type { Bounds2 } from '../frontage';
import { propOf } from './lookup';
import { cellSize, measureObject, type ObjectSize } from './measure';
import { RESERVED, type Reservations } from './reserve';
import type { Setting } from './spots';
import { cellKey } from './surfaceMix';
import type { RegionalInput } from './types';

export interface Kit {
  readonly id: string;
  readonly file?: string;
  readonly size: ObjectSize;
}

/** Each prop of a pack, measured once. */
export const propsOf = (input: RegionalInput, span: SourceSpan) => {
  const kits = new Map<string, Kit>();
  return (ref: WorldContentRef): Kit => {
    const { id, file } = propOf(input.packs, ref, span);
    let found = kits.get(id);
    if (!found) {
      const size = file
        ? measureObject(input.objectOf(file), input.intent.block / 1000)
        : cellSize(id);
      kits.set(id, (found = { id, file, size }));
    }
    return found;
  };
};

/** A prop as a thing of this block symbol. */
export const settingOf = (symbol: string, { id, size, file }: Kit): Setting => ({
  block: { symbol, use: { id } },
  kind: file ? 'prop' : 'block',
  support: 'land',
  size,
  behaviour: undefined,
});

/** Whether a footprint keeps a clearance from doors, walks and what others set. */
export const isFree = (
  { mask, index }: Reservations,
  f: Bounds2,
  clear: number,
  own?: ReadonlySet<string>,
): boolean => {
  for (let z = f.minZ - clear; z <= f.maxZ + clear; z += 1) {
    for (let x = f.minX - clear; x <= f.maxX + clear; x += 1) {
      const at = index(x, z);
      const flags = at < 0 ? 0 : mask[at]!;
      if (flags & (RESERVED.walk | RESERVED.sight)) return false;
      if (flags & RESERVED.taken && !own?.has(cellKey(x, z))) return false;
    }
  }
  return true;
};
