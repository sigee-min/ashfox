import { round4 } from '@ashfox/internal-contracts';
import type { InteriorPropKind, InteriorRoomInput } from './contract';

export type RoomActivity =
  | 'cook'
  | 'prepare'
  | 'store'
  | 'eat'
  | 'bar_service'
  | 'hearth'
  | 'dining'
  | 'forge'
  | 'anvil_work'
  | 'quench'
  | 'tool_storage'
  | 'sleep'
  | 'clothing_storage'
  | 'light'
  | 'work_desk'
  | 'seating'
  | 'bookshelf';

export const ROOM_ACTIVITY_CONTRACTS: Readonly<Record<string, readonly RoomActivity[]>> = {
  kitchen: ['cook', 'prepare', 'store', 'eat'],
  tavern: ['bar_service', 'hearth', 'dining'],
  smithy: ['forge', 'anvil_work', 'quench', 'tool_storage'],
  workshop: ['forge', 'anvil_work', 'tool_storage'],
  bedroom: ['sleep', 'clothing_storage', 'light'],
  study: ['work_desk', 'seating', 'bookshelf', 'light'],
  living: ['seating', 'hearth', 'store'],
  barracks: ['sleep', 'store', 'light'],
  command: ['work_desk', 'seating', 'light'],
  storage: ['store', 'light'],
};

const PROP_ACTIVITIES: Readonly<Partial<Record<InteriorPropKind, readonly RoomActivity[]>>> = {
  cooking_stove: ['cook', 'hearth', 'light'],
  fireplace: ['hearth', 'cook', 'forge', 'light'],
  pot_rack: ['cook', 'prepare'],
  table: ['prepare', 'eat', 'dining', 'work_desk', 'anvil_work'],
  dining_set: ['eat', 'dining', 'seating'],
  low_table: ['eat', 'seating'],
  counter: ['bar_service', 'prepare'],
  l_counter: ['bar_service', 'prepare'],
  tavern_bar: ['bar_service', 'seating'],
  cabinet: ['store', 'clothing_storage', 'tool_storage'],
  wardrobe: ['clothing_storage', 'store'],
  shelving: ['store', 'bookshelf', 'tool_storage'],
  wall_shelf: ['store', 'bookshelf'],
  spice_shelf: ['store', 'prepare'],
  barrel_rack: ['store', 'bar_service'],
  grain_sacks: ['store'],
  woodpile: ['store', 'hearth'],
  linen_basket: ['clothing_storage', 'store'],
  washstand: ['store'],
  loom: ['prepare', 'anvil_work'],
  anvil: ['anvil_work'],
  quench_trough: ['quench'],
  tool_rack: ['tool_storage'],
  bed: ['sleep'],
  bedroom_suite: ['sleep', 'clothing_storage'],
  nightstand: ['light', 'store'],
  chair: ['seating'],
  swivel_chair: ['seating'],
  stool: ['seating'],
  bench: ['seating', 'dining'],
  sofa: ['seating'],
  cushion: ['seating'],
  pendant: ['light'],
  chandelier: ['light'],
  terminal: ['work_desk', 'light'],
  console_terminal: ['work_desk', 'light'],
  study_nook: ['work_desk', 'seating'],
  hearth_lounge: ['hearth', 'seating'],
};

export interface RoomActivityReport {
  readonly contractKey: string | null;
  readonly required: readonly RoomActivity[];
  readonly satisfied: readonly RoomActivity[];
  readonly missing: readonly RoomActivity[];
  readonly ratio: number;
}

const resolveContractKey = (room: InteriorRoomInput): string | null => {
  const k = room.kind.toLowerCase();
  const n = room.room_id.toLowerCase();
  if (/smithy|forge/.test(n)) return 'smithy';
  if (/barn|stall|stable|thresh/.test(n)) return 'storage';
  if (/kitchen/.test(n) && k === 'kitchen') return 'kitchen';
  return ROOM_ACTIVITY_CONTRACTS[k] ? k : null;
};

/** Evaluates functional activity completeness for a compiled interior room. */
export const evaluateRoomActivities = (room: InteriorRoomInput): RoomActivityReport => {
  const contractKey = resolveContractKey(room);
  const required = contractKey ? ROOM_ACTIVITY_CONTRACTS[contractKey]! : [];
  if (required.length === 0) {
    return {
      contractKey: null,
      required: [],
      satisfied: [],
      missing: [],
      ratio: 1,
    };
  }
  const have = new Set<RoomActivity>();
  for (const prop of room.props ?? []) {
    for (const act of PROP_ACTIVITIES[prop.kind] ?? []) have.add(act);
  }
  for (const vol of room.volumes) {
    if (vol.kind === 'alcove' && vol.alcove_kind === 'fireplace') {
      have.add('hearth');
      have.add('forge');
      have.add('cook');
    }
  }
  const satisfied = required.filter((a) => have.has(a));
  const missing = required.filter((a) => !have.has(a));
  return {
    contractKey,
    required,
    satisfied,
    missing,
    ratio: round4(satisfied.length / required.length),
  };
};
