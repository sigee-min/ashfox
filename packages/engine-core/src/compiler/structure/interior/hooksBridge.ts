import { STD_SCHEMAS } from '../../../hooks/stdSchemas';
import { canonicalRotatePoint } from '../../../model/transform';
import { add3, scale3, sub3 } from '../../../math/vec3';
import { PANEL_JOINT } from '../panels';
import { surfaceOf } from '../../surface/surfaceLookup';
import { emissionEmitsPointLight } from '../../../project/program/syntax/emission';
import { linearRgbToHex } from '../../../textures/colorSpace';
import { boxYawCosSin, rotateBoxCorner } from './propFootprint';
import type {
  CompiledAnchor,
  HookAnchorDecl,
  HookNumberUnit,
  HookPropAssignment,
  HooksDocument,
  HookSchemaDecl,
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
  STATION_HOOK,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type PlayableInteriorHook,
  type PlayableInteriorMeta,
  type StructureGrid,
  type StructurePanel,
} from '../contract';
import { packCellKey, type StructureCatalog } from '../tiles';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const emitLightsAndAudio = (
  catalog: StructureCatalog,
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  hooks: PlayableInteriorHook[],
  scope: string,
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
      id: `${scope}:${box.id}`,
      position: [x / U, y / U, z / U],
      color: box.color_tint ?? linearRgbToHex(color),
      emission: output,
      default_on: true,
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
  scope: string,
): PlayableInteriorMeta => {
  const hooks = [...layoutHooks];
  emitLightsAndAudio(catalog, room, ir, hooks, scope);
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

const schemaAndPropsForHook = (
  hook: PlayableInteriorHook,
  span: HookSourceSpan,
  schemas: ReadonlyMap<string, HookSchemaDecl>,
): { readonly schema: string; readonly props: readonly HookPropAssignment[] } => {
  switch (hook.kind) {
    case 'toggle_light': {
      const schema = schemas.get('ownership') ?? defaults.get('ownership');
      const cap = schema?.capability;
      if (!schema || cap?.kind !== 'ownership')
        throw new Error('Missing light ownership capability');
      return {
        schema: schema.id,
        props: [
          strProp(cap.color, hook.color, span),
          numProp(cap.intensity, hook.emission.intensity, 'plain', span),
          numProp(cap.radius, hook.emission.radius, 'plain', span),
          ...(hook.emission.kind ? [refProp(cap.emission, hook.emission.kind, span)] : []),
          boolProp(cap.initial, hook.default_on, span),
        ],
      };
    }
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
  schemas: ReadonlyMap<string, HookSchemaDecl>,
): HookAnchorDecl => {
  const facing: CardinalFacing = 'facing' in hook ? hook.facing : 'south';
  const { schema, props } = schemaAndPropsForHook(hook, span, schemas);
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

function generatedSchemas(schemas: readonly HookSchemaDecl[]) {
  const lookup = new Map<string, HookSchemaDecl>();
  for (const schema of schemas) {
    const cap = schema.capability;
    if (cap?.kind !== 'hinge' && cap?.kind !== 'slide' && cap?.kind !== 'ownership') continue;
    const prior = lookup.get(cap.kind);
    if (prior)
      throw new Error('Ambiguous ' + cap.kind + ' capabilities: ' + prior.id + ', ' + schema.id);
    lookup.set(cap.kind, schema);
  }
  return lookup;
}

const defaults = generatedSchemas(STD_SCHEMAS);

const panelDeclaration = (
  panel: StructurePanel,
  span: HookSourceSpan,
  schemas: ReadonlyMap<string, HookSchemaDecl>,
): HookAnchorDecl => {
  const kind = panel.motion.startsWith('hinge') ? 'hinge' : 'slide';
  const schema = schemas.get(kind) ?? defaults.get(kind);
  const cap = schema?.capability;
  if (!schema || (cap?.kind !== 'hinge' && cap?.kind !== 'slide'))
    throw new Error('Missing panel capability ' + kind);
  const offset = canonicalRotatePoint(sub3(panel.pivot, [8, 0, 8]), [0, panel.rotation, 0]);
  const at = add3(add3(panel.cell, [0.5, 0, 0.5]), scale3(offset, 1 / U));
  const distance = Math.abs(panel.travel);
  return {
    kind: 'anchor',
    id: panel.placement + ':' + PANEL_JOINT,
    schema: schema.id,
    at,
    space: '3d',
    facing: panel.facing,
    span,
    props: [
      strProp(cap.target, PANEL_JOINT, span),
      cap.kind === 'hinge'
        ? numProp(cap.swing, distance, 'degree', span)
        : numProp(cap.travel, distance / U, 'block', span),
    ],
  };
};

const compileInteriorAnchors = (
  gridId: string,
  anchors: readonly HookAnchorDecl[],
  validRoomIds: readonly string[],
  schemas: readonly HookSchemaDecl[],
): readonly CompiledAnchor[] => {
  const unit: HookSourceUnit = Object.freeze({
    header: 'ashfox 1',
    unitKind: 'structure',
    id: gridId,
    file: `interior:${gridId}`,
    imports: Object.freeze([]),
    schemas,
    anchors: Object.freeze(anchors),
    volumes: Object.freeze([]),
    componentVolumes: Object.freeze([]),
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
  const interiors = grid.interiors ?? [];
  const panels = grid.panels ?? [];
  if (!interiors.length && !panels.length) return baseHooks;
  const doc = baseHooks ?? emptyHooksDocument(grid.id);
  const seen = new Set(doc.anchors.map((a) => a.id));
  const span = generatedSpan(grid.id);
  const schemas = generatedSchemas(doc.schemas);
  const anchorDecls = panels.map((p) => panelDeclaration(p, span, schemas));
  const mounted = interiors.flatMap((room) => room.anchors ?? []);
  const projected = new Set(mounted.map((a) => a.id));
  for (const anchor of mounted) seen.add(anchor.id);
  for (const room of interiors) {
    for (const hook of room.playable_meta.hooks) {
      if (projected.has(hook.id)) continue;
      const id =
        hook.kind === 'toggle_light' ? hook.id : nextUniqueAnchorId(seen, hook.id, room.room_id);
      anchorDecls.push(toInteriorAnchorDecl(hook, room.room_id, id, span, schemas));
    }
  }
  if (!anchorDecls.length && !mounted.length) return baseHooks;
  const validRoomIds = [
    ...new Set([...grid.rooms.map((r) => r.name), ...interiors.map((r) => r.room_id)]),
  ];
  const extraAnchors = compileInteriorAnchors(grid.id, anchorDecls, validRoomIds, doc.schemas);
  const targets = new Map(panels.map((p, i) => [anchorDecls[i]!.id, p]));
  const merged = [
    ...doc.anchors,
    ...mounted,
    ...extraAnchors.map((a) => {
      const panel = targets.get(a.id);
      if (!panel) return a;
      const aperture = panel.opening?.aperture;
      return { ...a, placement: panel.placement, ...(aperture ? { aperture } : {}) };
    }),
  ].sort((a, b) => compareText(a.id, b.id));
  if (merged.some((a, i) => i > 0 && a.id === merged[i - 1]!.id))
    throw new Error('Duplicate structure anchor in ' + grid.id);
  return Object.freeze({
    ...doc,
    anchors: Object.freeze(merged),
  });
};
