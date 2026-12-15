import { asState } from '../support/blocks';
import { AIR_STATE } from '../../src/project/structure/block';
import { parseStructureSource } from '../../src/index';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import type { StructureOp } from '../../src/project/structure/contract';
import { createEvalState, IDENTITY_FRAME } from '../../src/compiler/structure/weather/weathering';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { createOpContext } from '../../src/compiler/structure/ops/opContext';
import { ARCH_OP_HANDLERS } from '../../src/compiler/structure/ops/opsArch';
import { testStructureCatalog } from './look';
import { literal } from './blocks';

const file = 'fixture.ashfox';
const source =
  'ashfox 1\nstructure hall { density = 2; seed = 1; size = (96b, 10b, 64b); palette { stone = stone; } set { at = (0b, 0b, 0b); block = stone; } }';
const relative = (_: string, path: string) => path;
const { units } = resolveStructureUnitDesigns(
  new Map([[file, parseStructureSource(source, file)]]),
  relative,
);
type Facade = Extract<StructureOp, { op: 'facade' }>;

export const facadeFixture = (rooms: StructureRoomMeta[], frame = IDENTITY_FRAME) => {
  const state = createEvalState(testStructureCatalog, file, units, relative);
  rooms.forEach(state.registerRoom);
  const writes: unknown[][] = [];
  const ctx = createOpContext(state, file, frame, 0, ARCH_OP_HANDLERS.facade);
  const place = (targets: Facade['targets'], openings: Facade['openings']) =>
    ARCH_OP_HANDLERS.facade(
      {
        ...ctx,
        putVoxel: (pos, s, a) => {
          if (typeof s === 'symbol') throw new Error('unexpected carve');
          writes.push(
            s === AIR_STATE ? [...pos] : [...pos, s.block === 'rock' ? 'rock' : literal(s), a],
          );
        },
        resolvePalette: (key) => ({
          state: asState(key === 'stone' ? 'rock' : key.split('/')[0]!),
          assetAlias: key.split('/')[1] ?? null,
        }),
        fail: (code, message) => {
          throw new Error(code + ' ' + message);
        },
      },
      { op: 'facade', targets, openings },
    );
  return { place, result: { metadata: state.openingPlan.committed, writes } };
};
