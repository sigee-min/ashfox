import { alcoveForms } from '../../../../../library/sdk/language/interior';
import type { StructureCatalog } from '../tiles/catalog';
import { clamp01 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { AcousticSpace } from '../../../project/structure/contract';
import { packCellKey } from '../tiles/voxelKey';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorAudioCueKind,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PlayableInteriorHook,
  type PlayableInteriorMeta,
  type SubVoxelBoxIR,
} from './contract';
import { resolvePartitionGeometry } from './volumeOps';
import { boxYawCosSin, rotateBoxCorner } from './zoneRect';

const doorPivotFor = (op: InteriorOpeningSpan): Vec3 => {
  const left = op.hinge !== 'right';
  if (op.wall === 'north' || op.wall === 'south')
    return [left ? op.from[0] : op.to[0] + 1, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5];
  return [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], left ? op.from[2] : op.to[2] + 1];
};

const emitDoorHooks = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  hooks: PlayableInteriorHook[],
): void => {
  const kind = catalog.style(room.style_dna.arch).sliding_doors ? 'slide' : 'hinge';
  for (const op of room.openings) {
    if (op.kind !== 'door') continue;
    const position: Vec3 = [
      (op.from[0] + op.to[0] + 1) * 0.5,
      op.from[1],
      (op.from[2] + op.to[2] + 1) * 0.5,
    ];
    hooks.push({
      kind,
      id: `${kind}_${op.id}`,
      position,
      facing: op.wall,
      pivot: doorPivotFor(op),
      travel: kind === 'slide' ? 1 : 90,
      target_id: op.id,
    });
  }
};

const emitPartitionHooks = (room: InteriorRoomInput, hooks: PlayableInteriorHook[]): void => {
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    const doorway = resolvePartitionGeometry(room, vol)?.doorway;
    if (!doorway?.slide) continue;
    // Anchor the interaction at the base center of the first emitted sliding leaf.
    const [x0, y0, z0, x1, , z1] = doorway.slide.leafAt(doorway.from);
    const pos: Vec3 = [(x0 + x1) / (2 * u), y0 / u, (z0 + z1) / (2 * u)];
    hooks.push({
      kind: 'slide',
      id: `slide_${vol.id}`,
      position: pos,
      facing: vol.axis === 'x' ? 'north' : 'west',
      pivot: pos,
      travel: doorway.slide.travel,
      target_id: vol.id,
    });
  }
};

type InteriorEmitterLight = Extract<PlayableInteriorHook, { kind: 'toggle_light' }>;

/** Each emissive box owns one independently anchored light, including multi-emitter fixtures. */
const lightForEmitter = (roomId: string, box: SubVoxelBoxIR): InteriorEmitterLight => {
  const [x0, y0, z0] = box.from_16;
  const [x1, y1, z1] = box.to_16;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const [x, y, z] = rotateBoxCorner(
    (x0 + x1) / 2,
    (y0 + y1) / 2,
    (z0 + z1) / 2,
    box.pivot_16,
    cos,
    sin,
  );
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  return {
    kind: 'toggle_light',
    id: `toggle_${box.id}`,
    position: [x / u, y / u, z / u],
    color: box.color_tint ?? '#ffd080',
    default_on: true,
    light_id: `${roomId}:${box.id}`,
  };
};

const emitLightToggleHooks = (
  roomId: string,
  ir: InteriorSubVoxelIR,
  hooks: PlayableInteriorHook[],
): void => {
  const seen = new Set<string>();
  for (const box of ir.boxes) {
    if (box.layer !== 'emissive' || seen.has(box.id)) continue;
    seen.add(box.id);
    hooks.push(lightForEmitter(roomId, box));
  }
};

const pushAudio = (
  hooks: PlayableInteriorHook[],
  id: string,
  pos: Vec3,
  [cue_kind, radius, gain_db]: readonly [InteriorAudioCueKind, number, number],
): void => {
  hooks.push({
    kind: 'audio_emitter',
    id: `audio_${id}`,
    cue_kind,
    sound_id: `ambient/${cue_kind}`,
    position: pos,
    radius,
    gain_db,
  });
};

const AUDIO_SPEC: Readonly<Record<string, readonly [InteriorAudioCueKind, number, number]>> = {
  [alcoveForms.firebox]: ['hearth_crackle', 8, -8],
  tokonoma: ['chime', 8, -12],
  [alcoveForms.votive]: ['chime', 8, -12],
  cryo_pod: ['tech_hum', 6, -11],
};

const emitAudioHooks = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  hooks: PlayableInteriorHook[],
): void => {
  const center: Vec3 = [
    (room.bounds_from[0] + room.bounds_to[0] + 1) * 0.5,
    room.bounds_from[1] + 1,
    (room.bounds_from[2] + room.bounds_to[2] + 1) * 0.5,
  ];
  for (const vol of room.volumes) {
    const spec = vol.kind === 'alcove' ? AUDIO_SPEC[vol.alcove_kind] : undefined;
    if (spec) pushAudio(hooks, vol.id, center, spec);
  }
  const u = SUBVOXEL_UNITS_PER_BLOCK;
  for (const s of room.stories ?? []) {
    const sp = catalog.vignette(s.kind, room.room_id).audio;
    if (sp)
      pushAudio(
        hooks,
        s.id,
        [s.center_xz_16[0] / u, s.surface_y_16 / u, s.center_xz_16[1] / u],
        [sp.cue, sp.radius, sp.gain_db],
      );
  }
};

/**
 * Emits playable_meta for a solved room. Seat, station, and prop hooks come from the compiled
 * layout, so they sit on the geometry they describe; room openings, partitions, and lights add theirs.
 */
export const emitPlayableInteriorMeta = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  layoutHooks: readonly PlayableInteriorHook[],
  acousticSpace: AcousticSpace,
): PlayableInteriorMeta => {
  const hooks: PlayableInteriorHook[] = [];
  emitDoorHooks(catalog, room, hooks);
  emitPartitionHooks(room, hooks);
  hooks.push(...layoutHooks);
  emitLightToggleHooks(room.room_id, ir, hooks);
  emitAudioHooks(catalog, room, hooks);
  const w = Math.max(1, room.bounds_to[0] - room.bounds_from[0] + 1);
  const d = Math.max(1, room.bounds_to[2] - room.bounds_from[2] + 1);
  const uniqueXz = new Set(ir.clear_path_cells.map((c) => packCellKey(c[0], c[2])));
  return {
    schema_version: 1,
    room_id: room.room_id,
    acoustic_space: acousticSpace,
    hooks,
    clear_path_cells: ir.clear_path_cells,
    walkable_ratio: clamp01(uniqueXz.size / Math.max(1, w * d)),
  };
};
