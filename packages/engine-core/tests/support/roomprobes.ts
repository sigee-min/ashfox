import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import {
  resolveRoomTrimProfile,
  resolveTrimProfileAt,
} from '../../src/compiler/structure/trim/roomTrim';

export const assertRoomProbes = (grid: StructureGrid): void => {
  const base = resolveTrimProfile(testStructureCatalog.trim, 'modern');
  for (const n of [64, 128]) {
    let checks = 0;
    const interiors = Array.from({ length: n }, (_, i) => {
      const room = grid.interiors![i % 2]!;
      const x = (i % 8) * 16;
      const y = Math.floor(i / 8) * 16;
      const from = new Proxy([x, y, 0] as const, {
        get(target, key) {
          if (key === '0') checks++;
          return Reflect.get(target, key);
        },
      });
      return {
        ...room,
        room_id: String(i),
        input: { ...room.input, bounds_from: from, bounds_to: [x + 7, y + 7, 7] as const },
      };
    });
    const indexed = { ...grid, interiors };
    const profiles = interiors.map((room) => resolveRoomTrimProfile(indexed, room.room_id, base));
    checks = 0;
    for (let i = 0; i < n; i++) {
      const x = (i % 8) * 16;
      const y = Math.floor(i / 8) * 16;
      assert.equal(resolveTrimProfileAt(indexed, x, y, 0, base), profiles[i]);
      assert.equal(resolveTrimProfileAt(indexed, x + 8, y + 8, 8, base), profiles[i]);
      assert.equal(resolveTrimProfileAt(indexed, x, y - 1, 0, base), base);
    }
    assert.ok(checks >= n && checks <= 8 * n, `${checks} candidate tests for ${n} rooms`);
  }
};
