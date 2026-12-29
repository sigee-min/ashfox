import { surfaceOf } from '../../surface/surfaceLookup';
import { emissionEmitsPointLight } from '../../../project/program/syntax/emission';
import { linearRgbToHex } from '../../../textures/colorSpace';
import { boxYawCosSin, rotateBoxCorner } from './propFootprint';
import { resolvePartitionGeometry } from './partition';
import type {
  CompiledAnchor,
  HookAnchorDecl,
  HookNumberUnit,
  HookPropAssignment,
  HooksDocument,
  HookSourceSpan,
  HookSourceUnit,
} from '../../../hooks/contract';
import { emptyHooksDocument } from '../../../hooks/resolve';
import { validateHooksUnit } from '../../../hooks/validate';
import type { Vec3 } from '../../../model/identity';
import type { SourcePosition } from '../../../project/source/contract';
import { type AcousticSpace, type CardinalFacing } from '../../../project/structure/contract';
import { clamp01, compareText } from '@ashfox/internal-contracts';
import {
  openingId,
  STATION_HOOK,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PlayableInteriorHook,
  type PlayableInteriorMeta,
  type StructureGrid,
  type StructureOpeningMeta,
} from '../contract';
import { packCellKey, type StructureCatalog } from '../tiles';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const doorPivotFor = (op: StructureOpeningMeta): Vec3 => {
  const left = op.hinge !== 'right';
  return op.wall === 'north' || op.wall === 'south'
    ? [left ? op.from[0] : op.to[0] + 1, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5]
    : [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], left ? op.from[2] : op.to[2] + 1];
};

const emitRoomOpeningsAndAudio = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  hooks: PlayableInteriorHook[],
): void => {
  const doorKind = catalog.style(room.style_dna.arch).sliding_doors ? 'slide' : 'hinge';
  for (const [idx, op] of room.openings.entries()) {
    if (op.kind !== 'door') continue;
    const opId = openingId(op, idx);
    hooks.push({
      kind: doorKind,
      id: `${doorKind}_${opId}`,
      position: [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5],
      facing: op.wall,
      pivot: doorPivotFor(op),
      travel: doorKind === 'slide' ? 1 : 90,
      target_id: opId,
    });
  }
  for (const vol of room.volumes) {
    if (vol.kind !== 'partition') continue;
    const doorway = resolvePartitionGeometry(room, vol)?.doorway;
    if (!doorway?.slide) continue;
    const [x0, y0, z0, x1, , z1] = doorway.slide.leafAt(doorway.from);
    const pos: Vec3 = [(x0 + x1) / (2 * U), y0 / U, (z0 + z1) / (2 * U)];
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

const emitLightsAndAudio = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  hooks: PlayableInteriorHook[],
): void => {
  const seen = new Set<string>();
  for (const box of ir.boxes) {
    if (box.layer !== 'emissive' || seen.has(box.id)) continue;
    const emission = surfaceOf({ id: room.room_id, surfaces: catalog.surfaces }, box.tile_id).value
      .emissive;
    if (!emissionEmitsPointLight(emission)) continue;
    const { color, ...output } = emission;
    seen.add(box.id);
    const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
    const [x, y, z] = rotateBoxCorner(
      (box.from_16[0] + box.to_16[0]) / 2,
      (box.from_16[1] + box.to_16[1]) / 2,
      (box.from_16[2] + box.to_16[2]) / 2,
      box.pivot_16,
      cos,
      sin,
    );
    hooks.push({
      kind: 'toggle_light',
      id: `toggle_${box.id}`,
      position: [x / U, y / U, z / U],
      color: box.color_tint ?? linearRgbToHex(color),
      emission: output,
      default_on: true,
      light_id: `${room.room_id}:${box.id}`,
    });
  }
  const center: Vec3 = [
    (room.bounds_from[0] + room.bounds_to[0] + 1) * 0.5,
    room.bounds_from[1] + 1,
    (room.bounds_from[2] + room.bounds_to[2] + 1) * 0.5,
  ];
  for (const vol of room.volumes) {
    const audio = vol.kind === 'alcove' ? vol.profile.audio : undefined;
    if (audio)
      hooks.push({
        kind: 'audio_emitter',
        id: `audio_${vol.id}`,
        cue_kind: audio.cue,
        sound_id: `ambient/${audio.cue}`,
        position: center,
        radius: audio.radius,
        gain_db: audio.gain_db,
      });
  }
  for (const s of room.stories ?? []) {
    const sp = catalog.vignette(s.kind, room.room_id).audio;
    if (sp)
      hooks.push({
        kind: 'audio_emitter',
        id: `audio_${s.id}`,
        cue_kind: sp.cue,
        sound_id: `ambient/${sp.cue}`,
        position: [s.center_xz_16[0] / U, s.surface_y_16 / U, s.center_xz_16[1] / U],
        radius: sp.radius,
        gain_db: sp.gain_db,
      });
  }
};

/** Emits playable_meta for a solved room. */

export const emitPlayableInteriorMeta = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  layoutHooks: readonly PlayableInteriorHook[],
  acousticSpace: AcousticSpace,
): PlayableInteriorMeta => {
  const hooks: PlayableInteriorHook[] = [];
  emitRoomOpeningsAndAudio(catalog, room, hooks);
  hooks.push(...layoutHooks);
  emitLightsAndAudio(catalog, room, ir, hooks);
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

const GENERATED_POS: SourcePosition = Object.freeze({ offset: 0, line: 1, column: 1 });

const generatedSpan = (gridId: string): HookSourceSpan =>
  Object.freeze({ file: `interior:${gridId}`, start: GENERATED_POS, end: GENERATED_POS });

const strProp = (name: string, value: string, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'string', value, span }), span });

const refProp = (name: string, value: string, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'ref', value, span }), span });

const numProp = (
  name: string,
  value: number,
  unit: HookNumberUnit,
  span: HookSourceSpan,
): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'number', value, unit, span }), span });

const boolProp = (name: string, value: boolean, span: HookSourceSpan): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'bool', value, span }), span });

const vec3Prop = (
  name: string,
  value: Vec3,
  unit: HookNumberUnit,
  span: HookSourceSpan,
): HookPropAssignment =>
  Object.freeze({ name, value: Object.freeze({ kind: 'vec3', value, unit, span }), span });

const nextUniqueAnchorId = (seen: Set<string>, rawId: string, roomId: string): string => {
  if (!seen.has(rawId)) {
    seen.add(rawId);
    return rawId;
  }
  const scoped = `${roomId}.${rawId}`;
  if (!seen.has(scoped)) {
    seen.add(scoped);
    return scoped;
  }
  let idx = 2;
  while (seen.has(`${scoped}_${idx}`)) idx += 1;
  const deduped = `${scoped}_${idx}`;
  seen.add(deduped);
  return deduped;
};

type DoorMotionHook = Extract<PlayableInteriorHook, { readonly kind: 'hinge' | 'slide' }>;

const hingeSideFor = (hook: DoorMotionHook): 'left' | 'right' => {
  const axis = hook.facing === 'north' || hook.facing === 'south' ? 0 : 2;
  return hook.pivot[axis] > hook.position[axis] ? 'right' : 'left';
};

const pivotOffsetFor = (hook: DoorMotionHook): Vec3 =>
  Object.freeze([
    hook.pivot[0] - hook.position[0],
    hook.pivot[1] - hook.position[1],
    hook.pivot[2] - hook.position[2],
  ]);

const doorMotionSchemaAndProps = (
  hook: DoorMotionHook,
  span: HookSourceSpan,
): { readonly schema: string; readonly props: readonly HookPropAssignment[] } =>
  hook.kind === 'hinge'
    ? {
        schema: 'std.door_hinge',
        props: [
          refProp('side', hingeSideFor(hook), span),
          numProp('swing_deg', hook.travel, 'degree', span),
          vec3Prop('pivot_offset', pivotOffsetFor(hook), 'block', span),
          boolProp('locked', false, span),
          strProp('target_id', hook.target_id, span),
        ],
      }
    : {
        schema: 'std.door_slide',
        props: [
          numProp('travel', hook.travel, 'block', span),
          boolProp('locked', false, span),
          strProp('target_id', hook.target_id, span),
        ],
      };

const schemaAndPropsForHook = (
  hook: PlayableInteriorHook,
  span: HookSourceSpan,
): { readonly schema: string; readonly props: readonly HookPropAssignment[] } => {
  switch (hook.kind) {
    case 'sit':
      return {
        schema: 'std.sit',
        props: [
          refProp('pose', 'chair', span),
          numProp('height_offset', hook.seat_height_16 / SUBVOXEL_UNITS_PER_BLOCK, 'plain', span),
          boolProp('allow_player', true, span),
          strProp('prop_id', hook.prop_id, span),
        ],
      };
    case 'hinge':
    case 'slide':
      return doorMotionSchemaAndProps(hook, span);
    case 'toggle_light':
      return {
        schema: 'std.toggle_light',
        props: [
          strProp('color', hook.color, span),
          numProp('intensity', hook.emission.intensity, 'plain', span),
          numProp('radius', hook.emission.radius, 'plain', span),
          ...(hook.emission.kind ? [refProp('emission', hook.emission.kind, span)] : []),
          boolProp('default_on', hook.default_on, span),
          strProp('light_id', hook.light_id, span),
        ],
      };
    case STATION_HOOK:
      return {
        schema: 'std.station',
        props: [strProp('station_kind', hook.station_kind, span)],
      };
    case 'audio_emitter':
      return {
        schema: 'std.sfx',
        props: [
          strProp('sound', hook.sound_id, span),
          strProp('cue_kind', hook.cue_kind, span),
          numProp('radius', hook.radius, 'plain', span),
          numProp('gain_db', hook.gain_db, 'db', span),
          boolProp('loop', true, span),
        ],
      };
  }
};

const toInteriorAnchorDecl = (
  hook: PlayableInteriorHook,
  roomId: string,
  id: string,
  span: HookSourceSpan,
): HookAnchorDecl => {
  const facing: CardinalFacing = 'facing' in hook ? hook.facing : 'south';
  const { schema, props } = schemaAndPropsForHook(hook, span);
  const at: Vec3 = Object.freeze([hook.position[0], hook.position[1], hook.position[2]]);
  return Object.freeze({
    kind: 'anchor',
    id,
    schema,
    parent: Object.freeze({ kind: 'room', id: roomId }),
    at,
    space: '3d',
    facing,
    props: Object.freeze(props),
    span,
  });
};

const compileInteriorAnchors = (
  gridId: string,
  anchors: readonly HookAnchorDecl[],
  validRoomIds: readonly string[],
): readonly CompiledAnchor[] => {
  const unit: HookSourceUnit = Object.freeze({
    header: 'ashfox 1',
    unitKind: 'structure',
    id: gridId,
    file: `interior:${gridId}`,
    imports: Object.freeze([]),
    schemas: Object.freeze([]),
    anchors: Object.freeze(anchors),
    volumes: Object.freeze([]),
    cues: Object.freeze([]),
    meta: Object.freeze([]),
    zones: Object.freeze([]),
    mcBlocks: Object.freeze([]),
  });
  const validated = validateHooksUnit(unit, { validParentIds: { rooms: validRoomIds } });
  if (!validated.ok) {
    const detail = validated.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ');
    throw new Error(`Generated interior hooks failed schema validation for "${gridId}": ${detail}`);
  }
  return validated.document.anchors;
};

/** Merges schema-validated interior interaction and spatial audio anchors into the structure HooksDocument. */
export const mergeInteriorHooks = (
  grid: StructureGrid,
  baseHooks: HooksDocument | undefined,
): HooksDocument | undefined => {
  const interiors = grid.interiors;
  if (!interiors || interiors.length === 0) return baseHooks;
  const doc = baseHooks ?? emptyHooksDocument(grid.id);
  const seen = new Set(doc.anchors.map((a) => a.id));
  const span = generatedSpan(grid.id);
  const anchorDecls: HookAnchorDecl[] = [];
  const mounted = interiors.flatMap((room) => room.anchors ?? []);
  const projected = new Set(mounted.map((a) => a.id));
  for (const anchor of mounted) seen.add(anchor.id);
  for (const room of interiors) {
    for (const hook of room.playable_meta.hooks) {
      if (projected.has(hook.id)) continue;
      const id = nextUniqueAnchorId(seen, hook.id, room.room_id);
      anchorDecls.push(toInteriorAnchorDecl(hook, room.room_id, id, span));
    }
  }
  if (!anchorDecls.length && !mounted.length) return baseHooks;
  const validRoomIds = [
    ...new Set([...grid.rooms.map((r) => r.name), ...interiors.map((r) => r.room_id)]),
  ];
  const extraAnchors = compileInteriorAnchors(grid.id, anchorDecls, validRoomIds);
  const merged = [...doc.anchors, ...mounted, ...extraAnchors].sort((a, b) =>
    compareText(a.id, b.id),
  );
  return Object.freeze({
    ...doc,
    anchors: Object.freeze(merged),
  });
};
