import { testStructure } from '../support/interior';
import { buildCirculationSnapshot } from '../../src/compiler/structure/interior/solverPath';
import { testStructureCatalog } from '../support/look';
import type {
  InteriorRoomInput,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { solidsOf } from '../support/interior';
export const auditGeometry = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) => {
  const mounts = compileInteriorProps(room.props ?? []).custom_mounts;
  const circulation = buildCirculationSnapshot(room, testStructure(room, []), boxes, mounts);
  const ir = {
    room_id: room.room_id,
    units_per_block: 16 as const,
    boxes,
    clear_path_cells: circulation.clear_path_cells,
    corbel_blocked_cells: [],
  };
  const nbt = lowerInteriorToVanillaNbt(testStructureCatalog, room, ir);
  const audit = evaluateInteriorAudit(testStructureCatalog, {
    room,
    ir,
    mounts,
    circulation,
    solids: solidsOf(room),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(testStructureCatalog, room, ir, [], 'timber_room'),
    nbt,
  });
  return { circulation, audit, nbt };
};
