import { STATION_HOOK } from './contract';
import { compareText } from '@ashfox/internal-contracts';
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
import type { CardinalFacing } from '../../../project/structure/contract';
import type { StructureGrid } from '../contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type PlayableInteriorHook } from './contract';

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
