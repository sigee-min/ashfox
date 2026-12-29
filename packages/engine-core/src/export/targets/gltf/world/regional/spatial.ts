/** Finest mesh input, after basement excavation and before any reduction. */
import { spatialBoxes } from '../../../../../compiler/structure/meta/spatial';
import type {
  SpatialBody,
  SpatialBox,
  SpatialMedium,
} from '../../../../../../../library/sdk/spec/spatial';
import { skinAt, columnAt } from './columns';
import { COLUMN_FLAG, type Columns, type Sidecar } from './types';

export function spatialTerrain(view: Columns, kinds: readonly number[]): Sidecar {
  const boxes: SpatialBox[] = [];
  const media: SpatialMedium[] = [];
  const byKey = new Map<string, number>();
  function mediumIndex(kind: number, fields: Omit<SpatialMedium, 'body'>) {
    const key = JSON.stringify([fields.id, fields.surface, fields.direction]);
    const known = byKey.get(key);
    if (known !== undefined) return known;
    const body = kinds.indexOf(kind);
    if (body < 0) throw new Error('Missing regional medium profile');
    const index = media.push({ ...fields, body }) - 1;
    byKey.set(key, index);
    return index;
  }
  const { side } = view;
  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const i = columnAt(view, x, z);
      const add = (layer: SpatialBox[0], surface: number, low: number, high: number) => {
        if (low < high)
          boxes.push([
            layer,
            surface,
            x * 16,
            low * 8,
            z * 16,
            (x + 1) * 16,
            high * 8,
            (z + 1) * 16,
          ]);
      };
      for (const { low, high } of view.solids[i]!)
        add('terrain', skinAt(view, i, high).surface, low, high);
      if (view.flags[i]! & COLUMN_FLAG.bridge)
        add('bridge', view.roof[i]!, view.base[i]!, view.top[i]!);
      for (const { low, high, kind, ...fields } of view.media[i] ?? []) {
        add('water', mediumIndex(kind, fields), low, high);
      }
    }
  const body: SpatialBody = {
    boxes: spatialBoxes(boxes),
    media,
    frames: {},
    solids: [],
    sockets: [],
    ports: [],
  };
  return { role: 'spatial', bytes: new TextEncoder().encode(JSON.stringify(body)) };
}
