/** Finest mesh input, after basement excavation and before any reduction. */
import { spatialBoxes } from '../../../../../compiler/structure/meta/spatial';
import type { SpatialBody, SpatialBox } from '../../../../../../../library/sdk/spec/spatial';
import { skinAt, columnAt } from './columns';
import { COLUMN_FLAG, NO_WATER, type Columns, type Sidecar } from './types';

export function spatialTerrain(view: Columns): Sidecar {
  const boxes: SpatialBox[] = [];
  const { side } = view;
  for (let z = 0; z < side; z++)
    for (let x = 0; x < side; x++) {
      const i = columnAt(view, x, z);
      const top = view.ground[i]!,
        water = view.water[i]!;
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
      if (water !== NO_WATER) add('water', view.waterKind[i]!, top, water);
    }
  const body: SpatialBody = {
    boxes: spatialBoxes(boxes),
    frames: {},
    solids: [],
    sockets: [],
    ports: [],
  };
  return { role: 'spatial', bytes: new TextEncoder().encode(JSON.stringify(body)) };
}
