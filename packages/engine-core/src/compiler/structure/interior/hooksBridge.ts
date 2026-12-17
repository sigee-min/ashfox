import { alcoveForms, hangingEmissions } from '../../../../../library/sdk/language/interior';
import { clamp01, compareText } from '@ashfox/internal-contracts';
import type { StructureCatalog } from '../tiles/catalog';
import { add3, scale3 } from '../../../math/vec3';
import { facingToNormal, transformAnchor, transformPoint } from '../../../hooks/transform';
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
import type { AcousticSpace, CardinalFacing } from '../../../project/structure/contract';
import { CARDINAL_FACINGS } from '../../../project/structure/facings';
import type { StructureGrid } from '../contract';
import { northForwardInstanceYaw } from '../gridQuery';
import { packCellKey } from '../tiles/voxelKey';
import {
  STATION_HOOK,
  SUBVOXEL_UNITS_PER_BLOCK,
  type CustomPropMount,
  type InteriorAudioCueKind,
  type InteriorOpeningSpan,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PlayableInteriorHook,
  type PlayableInteriorMeta,
} from './contract';
import { resolvePartitionGeometry } from './volumeOps';
import { boxYawCosSin, rotateBoxCorner } from './zoneRect';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const mountAnchor = (socket: CompiledAnchor, mount: CustomPropMount, room: string) => {
  const id = [room, mount.id, socket.id].join(':');
  const { schema, props, position, normal, rotation, space } = socket;
  const turn = {
    kind: 'rotate',
    degrees: [0, northForwardInstanceYaw(mount.facing, mount.rotation_y_deg), 0],
  } as const;
  const offset = props.pivot_offset as Vec3 | undefined;
  const nextProps =
    schema === 'std.toggle_light'
      ? { ...props, light_id: id }
      : schema === 'std.sit'
        ? { ...props, prop_id: mount.id }
        : schema === 'std.door_slide' || schema === 'std.door_hinge'
          ? {
              ...props,
              ...(offset ? { pivot_offset: transformPoint(offset, [turn]) } : {}),
              target_id: [room, mount.id, props.target_id ?? socket.id].join(':'),
            }
          : props;
  return transformAnchor(
    {
      id,
      schema,
      position: scale3(position, 1 / U),
      normal,
      rotation,
      space,
      room,
      parent: { kind: 'room', id: room },
      props: nextProps,
    },
    { postTransforms: [turn, { kind: 'translate', offset: scale3(mount.at_16, 1 / U) }] },
  );
};

export const mountAnchors = (room: InteriorRoomInput, mounts: readonly CustomPropMount[]) => {
  const profiles = new Map(room.props?.map((s) => [s.id, s.profile]));
  const anchors: CompiledAnchor[] = [];
  const hangingLights: Vec3[] = [];
  for (const mount of mounts) {
    const profile = profiles.get(mount.id);
    if (!profile) continue;
    const hanging = profile.mount === 'ceiling' && profile.activities.includes('illuminate');
    for (const socket of profile.sockets) {
      const anchor = mountAnchor(socket, mount, room.room_id);
      anchors.push(anchor);
      if (
        hanging &&
        socket.schema === 'std.toggle_light' &&
        (socket.props.emission === hangingEmissions.lantern ||
          socket.props.emission === hangingEmissions.soul)
      )
        hangingLights.push(anchor.position);
    }
  }
  return { anchors, hangingLights };
};

const sfxHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook[] =>
  props.loop && typeof props.cue_kind === 'string'
    ? [
        {
          kind: 'audio_emitter',
          id,
          position,
          cue_kind: props.cue_kind,
          sound_id: String(props.sound),
          radius: Number(props.radius),
          gain_db: Number(props.gain_db ?? 0),
        },
      ]
    : [];

const lightHook = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook => ({
  kind: 'toggle_light',
  id,
  position,
  color: String(props.color),
  default_on: Boolean(props.default_on),
  light_id: id,
  emission: {
    ...(typeof props.radius === 'number' ? { radius: props.radius } : {}),
    ...(typeof props.intensity === 'number' ? { intensity: props.intensity } : {}),
    ...(props.emission
      ? {
          kind: props.emission as import('../../../../../library/sdk/language/interior').LightEmission,
        }
      : {}),
  },
});

export const interactionForAnchor = ({
  schema,
  id,
  position,
  normal,
  props,
}: CompiledAnchor): PlayableInteriorHook[] => {
  const facing =
    CARDINAL_FACINGS.find((dir) => facingToNormal(dir).every((v, i) => v === normal[i])) ?? 'south';
  switch (schema) {
    case 'std.door_hinge':
    case 'std.door_slide':
      return [
        {
          kind: schema === 'std.door_hinge' ? 'hinge' : 'slide',
          id,
          position,
          facing,
          pivot: props.pivot_offset ? add3(position, props.pivot_offset as Vec3) : position,
          travel: Number(schema === 'std.door_hinge' ? props.swing_deg : props.travel),
          target_id: String(props.target_id),
        },
      ];
    case 'std.toggle_light':
      return [lightHook(id, position, props)];
    case 'std.sit':
      return [
        {
          kind: 'sit',
          id,
          position,
          facing,
          seat_height_16: Number(props.height_offset) * U,
          prop_id: String(props.prop_id),
        },
      ];
    case 'std.sfx':
      return sfxHook(id, position, props);
    case 'std.station':
      return [
        { kind: STATION_HOOK, id, position, facing, station_kind: String(props.station_kind) },
      ];
    default:
      return [];
  }
};

const AUDIO_SPEC: Readonly<Record<string, readonly [InteriorAudioCueKind, number, number]>> = {
  [alcoveForms.firebox]: ['hearth_crackle', 8, -8],
  tokonoma: ['chime', 8, -12],
  [alcoveForms.votive]: ['chime', 8, -12],
  cryo_pod: ['tech_hum', 6, -11],
};

const doorPivotFor = (op: InteriorOpeningSpan): Vec3 => {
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
  for (const op of room.openings) {
    if (op.kind !== 'door') continue;
    hooks.push({
      kind: doorKind,
      id: `${doorKind}_${op.id}`,
      position: [(op.from[0] + op.to[0] + 1) * 0.5, op.from[1], (op.from[2] + op.to[2] + 1) * 0.5],
      facing: op.wall,
      pivot: doorPivotFor(op),
      travel: doorKind === 'slide' ? 1 : 90,
      target_id: op.id,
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
      color: box.color_tint ?? '#ffd080',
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
    const spec = vol.kind === 'alcove' ? AUDIO_SPEC[vol.alcove_kind] : undefined;
    if (spec)
      hooks.push({
        kind: 'audio_emitter',
        id: `audio_${vol.id}`,
        cue_kind: spec[0],
        sound_id: `ambient/${spec[0]}`,
        position: center,
        radius: spec[1],
        gain_db: spec[2],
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
