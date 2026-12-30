import { compareText, rootDiagnostics } from '@ashfox/internal-contracts';
import { isCardinal, transformFacing } from '../project/structure/facings';
import type { LightEmission } from '../project/structure/interiorKinds';
import type { Vec3 } from '../model/identity';
import {
  LIGHT_PARTS,
  HOOKS_DOCUMENT_SCHEMA_VERSION,
  type CompiledAnchor,
  type CompiledCue,
  type CompiledMeta,
  type CompiledVolume,
  type CompiledZone,
  type HookAnchorDecl,
  type HookCueDecl,
  type HookMetaDecl,
  type HookParentRef,
  type HooksDocument,
  type HookSchemaDecl,
  type HookSourceSpan,
  type HookSourceUnit,
  type HookValidationOptions,
  type HookValidationResult,
  type HookVolumeDecl,
  type HookZoneDecl,
} from './contract';
import { isArmorPieceMetaSchema, validateArmorClearance } from './armor/contract';
import {
  buildObbFromBox,
  transformAnchor,
  facingToNormal,
  facingToYawDegrees,
  obbToAabb,
} from './transform';
import {
  checkParentValid,
  compilePropsAgainstSchema,
  isValidMcBlockState,
  pushDiag,
  registerSchemas,
  type ValidationContext,
} from './validateChecks';

const ZERO3: Vec3 = Object.freeze([0, 0, 0]);
const DEFAULT_NORMAL: Vec3 = Object.freeze([0, 0, 1]);

const validateBoxBounds = (
  ctx: ValidationContext,
  hook: HookVolumeDecl | HookZoneDecl,
): { readonly min: Vec3; readonly max: Vec3 } => {
  const from = hook.from ?? ZERO3;
  const to = hook.to ?? ZERO3;
  if (hook.from && hook.to && (from[0] > to[0] || from[1] > to[1] || from[2] > to[2])) {
    pushDiag(
      ctx,
      'hooks.invalid-volume-bounds',
      `Volume "${hook.id}" has inverted bounds.`,
      hook.span,
      hook.id,
    );
  }
  return { min: from, max: to };
};

const parentTags = (
  parent: HookParentRef | undefined,
): Partial<Pick<CompiledAnchor, 'room' | 'bone' | 'floor'>> => ({
  ...(parent?.kind === 'room' ? { room: parent.id } : {}),
  ...(parent?.kind === 'bone' ? { bone: parent.id } : {}),
  ...(parent?.kind === 'floor' ? { floor: parent.id } : {}),
});

const checkUniqueId = (
  ctx: ValidationContext,
  seen: Set<string>,
  id: string,
  span: HookSourceSpan,
): void => {
  if (seen.has(id)) pushDiag(ctx, 'hooks.duplicate-id', `Duplicate hook id "${id}".`, span, id);
  seen.add(id);
};

const renderMcBlockTemplate = (
  template: string | undefined,
  facing: string | undefined,
  props: Readonly<Record<string, unknown>>,
): string | undefined =>
  template?.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, key: string) =>
    key === 'facing' ? (facing ?? 'north') : props[key] === undefined ? '' : String(props[key]),
  );

const checkMcBlock = (
  ctx: ValidationContext,
  mcBlock: string | undefined,
  span: HookSourceSpan,
): void => {
  if (mcBlock !== undefined && !isValidMcBlockState(mcBlock)) {
    pushDiag(ctx, 'hooks.invalid-mc-block', `Invalid Minecraft state "${mcBlock}".`, span, mcBlock);
  }
};

const anchorProperties = (
  cap: HookSchemaDecl['capability'],
  values: CompiledAnchor['props'],
  span: HookSourceSpan,
) => {
  if (cap?.kind !== 'ownership') return { props: values };
  const { [cap.emits]: emits, [cap.exclude]: exclude, ...props } = values;
  const paths = (v: unknown) =>
    typeof v === 'string' ? v.trim().split(/\s+/).filter(Boolean) : undefined;
  return { props, [LIGHT_PARTS]: { span, emits: paths(emits), exclude: paths(exclude) } };
};

function bindCapability(
  ctx: ValidationContext,
  a: HookAnchorDecl,
  compiled: ReturnType<typeof compilePropsAgainstSchema>,
): CompiledAnchor['capability'] {
  const { schema, props } = compiled;
  const cap = schema?.capability;
  if (!cap || cap.kind === 'hit_region') return;
  if (cap.kind === 'ownership') {
    const initial = props[cap.initial],
      color = props[cap.color],
      intensity = props[cap.intensity],
      radius = props[cap.radius],
      emission = props[cap.emission] as LightEmission | undefined;
    if (
      !a.at ||
      a.space !== '3d' ||
      typeof initial !== 'boolean' ||
      typeof color !== 'string' ||
      typeof intensity !== 'number' ||
      intensity < 0 ||
      typeof radius !== 'number' ||
      radius < 0
    ) {
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Expected a 3D emitter with initial state, color, intensity and radius.',
        a.span,
        a.id,
      );
      return;
    }
    return {
      kind: cap.kind,
      target: a.id,
      initial,
      color,
      intensity,
      radius,
      ...(emission ? { emission } : {}),
    };
  }
  if (cap.kind === 'entry') {
    if (
      ctx.unit.unitKind !== 'structure' ||
      (!a.at && a.parent?.kind !== 'room') ||
      a.space !== '3d'
    )
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Entry requires a structure socket in block space.',
        a.span,
        a.id,
      );
    return;
  }
  if (cap.kind === 'seat') {
    const profile = schema.fields
      .find((f) => f.name === cap.pose)
      ?.type.profiles?.find((p) => p.id === props[cap.pose]);
    if (!a.at || a.space !== '3d' || !profile) {
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Expected a 3D seat transform and a declared pose.',
        a.span,
        a.id,
      );
      return;
    }
    return { kind: cap.kind, target: a.id, profile };
  }
  const target = props[cap.target];
  const value = props[cap.kind === 'hinge' ? cap.swing : cap.travel];
  if (
    !a.at ||
    a.space !== '3d' ||
    typeof target !== 'string' ||
    !target.trim() ||
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > (cap.kind === 'hinge' ? 180 : 16)
  ) {
    pushDiag(
      ctx,
      'hooks.invalid-capability',
      'Expected a 3D pivot, part target and valid displacement.',
      a.span,
      a.id,
    );
    return;
  }
  return cap.kind === 'hinge'
    ? { kind: cap.kind, target, swingDegrees: value }
    : { kind: cap.kind, target, travelBlocks: value };
}

const compileAnchor = (
  ctx: ValidationContext,
  a: HookAnchorDecl,
  seenIds: Set<string>,
  mcOverrides: ReadonlyMap<string, string>,
): CompiledAnchor => {
  checkUniqueId(ctx, seenIds, a.id, a.span);
  checkParentValid(ctx, a.parent, a.id, a.span);
  const compiled = compilePropsAgainstSchema(ctx, a.schema, 'anchor', a.props, a.span);
  const capability = bindCapability(ctx, a, compiled);
  const frame = a.placement?.frame;
  const facing =
    frame && a.facing && isCardinal(a.facing) ? transformFacing(a.facing, frame) : a.facing;
  const mcBlock =
    mcOverrides.get(a.id) ??
    a.mcBlock ??
    renderMcBlockTemplate(compiled.schemaMcBlock, facing, compiled.props);
  checkMcBlock(ctx, mcBlock, a.span);
  return Object.freeze({
    id: a.id,
    ...(capability ? { capability } : {}),
    schema: compiled.canonicalSchema,
    position: a.at ?? ZERO3,
    normal: a.normal ?? (a.facing ? facingToNormal(a.facing) : DEFAULT_NORMAL),
    rotation: a.rotate ?? Object.freeze([0, a.facing ? facingToYawDegrees(a.facing) : 0, 0]),
    space: a.space,
    ...(a.parent ? { parent: a.parent } : {}),
    ...parentTags(a.parent),
    ...(mcBlock ? { mcBlock } : {}),
    ...anchorProperties(compiled.schema?.capability, compiled.props, a.span),
  });
};

const compileVolume = (
  ctx: ValidationContext,
  v: HookVolumeDecl,
  seenIds: Set<string>,
  mcOverrides: ReadonlyMap<string, string>,
): CompiledVolume => {
  checkUniqueId(ctx, seenIds, v.id, v.span);
  checkParentValid(ctx, v.parent, v.id, v.span);
  const compiled = compilePropsAgainstSchema(ctx, v.schema, 'volume', v.props, v.span);
  const bounds = validateBoxBounds(ctx, v);
  const cap = compiled.schema?.capability;
  let capability: CompiledVolume['capability'];
  if (cap?.kind === 'hit_region') {
    const multiplier = compiled.props[cap.multiplier];
    if (
      ctx.unit.unitKind !== 'model' ||
      v.parent?.kind !== 'bone' ||
      v.space !== '3d' ||
      !v.from ||
      !v.to ||
      v.rotate?.some((n) => n !== 0) ||
      bounds.min.some((n, i) => n >= bounds.max[i]!) ||
      typeof multiplier !== 'number' ||
      multiplier <= 0
    )
      pushDiag(
        ctx,
        'hooks.invalid-capability',
        'Expected bone-local box bounds and a positive multiplier.',
        v.span,
        v.id,
      );
    else capability = { kind: cap.kind, target: v.parent.id, multiplier };
  }
  const obb = buildObbFromBox(bounds.min, bounds.max, v.rotate);
  const aabb = obbToAabb(obb);
  const mcBlock =
    mcOverrides.get(v.id) ??
    v.mcBlock ??
    renderMcBlockTemplate(compiled.schemaMcBlock, undefined, compiled.props);
  checkMcBlock(ctx, mcBlock, v.span);
  return Object.freeze({
    id: v.id,
    ...(capability ? { capability } : {}),
    schema: compiled.canonicalSchema,
    min: aabb.min,
    max: aabb.max,
    obb,
    space: v.space,
    ...(v.parent ? { parent: v.parent } : {}),
    ...parentTags(v.parent),
    ...(v.enclosure ? { enclosure: v.enclosure } : {}),
    ...(mcBlock ? { mcBlock } : {}),
    props: compiled.props,
  });
};

const compileCue = (ctx: ValidationContext, c: HookCueDecl, seenIds: Set<string>): CompiledCue => {
  checkUniqueId(ctx, seenIds, c.id, c.span);
  if (c.at !== undefined && (c.from !== undefined || c.to !== undefined)) {
    pushDiag(
      ctx,
      'hooks.invalid-cue-timing',
      `Cue "${c.id}" mixes "at" and "from..to".`,
      c.span,
      c.id,
    );
  }
  if (
    (c.at !== undefined && c.at < 0) ||
    (c.from !== undefined && c.from < 0) ||
    (c.to !== undefined && c.to < 0)
  ) {
    pushDiag(ctx, 'hooks.invalid-cue-timing', `Cue "${c.id}" timing must be >= 0.`, c.span, c.id);
  }
  if (c.from !== undefined && c.to !== undefined && c.from > c.to) {
    pushDiag(ctx, 'hooks.invalid-cue-timing', `Cue "${c.id}" has from > to.`, c.span, c.id);
  }
  if (c.frame !== undefined && (!Number.isInteger(c.frame) || c.frame < 0)) {
    pushDiag(
      ctx,
      'hooks.invalid-cue-timing',
      `Cue "${c.id}" frame must be >= 0 int.`,
      c.span,
      c.id,
    );
  }
  const compiled = compilePropsAgainstSchema(ctx, c.schema, 'cue', c.props, c.span);
  return Object.freeze({
    id: c.id,
    schema: compiled.canonicalSchema,
    ...(c.clip ? { clip: c.clip } : {}),
    ...(c.at !== undefined ? { at: c.at } : {}),
    ...(c.from !== undefined ? { from: c.from } : {}),
    ...(c.to !== undefined ? { to: c.to } : {}),
    ...(c.frame !== undefined ? { frame: c.frame } : {}),
    props: compiled.props,
  });
};

const compileMeta = (
  ctx: ValidationContext,
  m: HookMetaDecl,
  seenIds: Set<string>,
): CompiledMeta => {
  checkUniqueId(ctx, seenIds, m.id, m.span);
  const compiled = compilePropsAgainstSchema(ctx, m.schema, 'meta', m.props, m.span);
  if (isArmorPieceMetaSchema(compiled.canonicalSchema)) {
    const clearanceU =
      typeof compiled.props.clearance_u === 'number' ? compiled.props.clearance_u : undefined;
    if (clearanceU !== undefined) {
      const issue = validateArmorClearance(clearanceU);
      if (issue) pushDiag(ctx, issue.code, issue.message, m.span, String(clearanceU));
    }
  }
  return Object.freeze({
    id: m.id,
    schema: compiled.canonicalSchema,
    ...(m.target ? { target: m.target } : {}),
    props: compiled.props,
  });
};

function compileAnchors(
  ctx: ValidationContext,
  seenIds: Set<string>,
  overrides: ReadonlyMap<string, string>,
): CompiledAnchor[] {
  const scopes = new Map([[ctx.unit.file, ctx]]);
  const anchors: CompiledAnchor[] = [];
  for (const a of ctx.unit.anchors) {
    const before = ctx.diagnostics.length;
    let scope = scopes.get(a.span.file);
    if (!scope && a.placement) {
      const owner = ctx.options.importedUnits![a.span.file]!;
      scope = {
        ...ctx,
        unit: { ...owner, unitKind: 'structure' },
        schemas: new Map(),
        importAliases: new Set(),
      };
      registerSchemas(scope);
      scopes.set(a.span.file, scope);
    }
    const binding = scope ?? ctx;
    const anchor = compileAnchor(binding, a, seenIds, overrides);
    const placement = a.placement;
    if (placement?.instance) {
      // The solved socket supplies the entry anchor and its routing capability.
      if (placement.kind !== 'socket') anchors.push(placeAnchor(ctx, a, anchor, placement.frame));
      else if (binding.schemas.get(a.schema)?.capability?.kind !== 'entry') anchors.push(anchor);
      for (let i = before; i < ctx.diagnostics.length; i++) {
        const d = ctx.diagnostics[i]!;
        ctx.diagnostics[i] = {
          ...d,
          message: 'Placement ' + placement.instance.slice(0, -1) + ': ' + d.message,
        };
      }
    } else anchors.push(anchor);
  }
  return anchors;
}

function placeAnchor(
  ctx: ValidationContext,
  a: HookAnchorDecl,
  anchor: CompiledAnchor,
  frame: NonNullable<HookAnchorDecl['placement']>['frame'],
): CompiledAnchor {
  if (
    frame.mirrorX ||
    a.space !== '3d' ||
    a.parent?.kind === 'bone' ||
    a.parent?.kind === 'surface'
  )
    pushDiag(
      ctx,
      'hooks.unsupported-placement',
      'Expected a 3D structure anchor with a rigid placement.',
      a.span,
      a.id,
    );
  const [x, y, z] = frame.offset;
  const offset: Vec3 =
    a.parent?.kind === 'room' ? ZERO3 : [x, a.parent?.kind === 'floor' ? 0 : y, z];
  return transformAnchor(anchor, {
    postTransforms: [
      { kind: 'rotate', degrees: [0, -frame.rotate, 0] },
      { kind: 'translate', offset },
    ],
  });
}

/** Validate a parsed hooks unit against closed schemas and compile a deterministic `HooksDocument`. */
export const validateHooksUnit = (
  unit: HookSourceUnit,
  options: HookValidationOptions = {},
): HookValidationResult => {
  const ctx: ValidationContext = {
    unit,
    options,
    schemas: new Map(),
    importAliases: new Set(),
    diagnostics: [],
  };
  registerSchemas(ctx);
  const seenIds = new Set<string>();
  const spatialIds = new Set<string>([
    ...unit.anchors.map((a) => a.id),
    ...unit.volumes.map((v) => v.id),
  ]);
  const mcOverrides = new Map<string, string>();
  for (const decl of unit.mcBlocks) {
    if (!spatialIds.has(decl.targetId)) {
      pushDiag(
        ctx,
        'hooks.unknown-mc-block-target',
        `Hook target "${decl.targetId}" does not exist.`,
        decl.span,
        decl.targetId,
      );
    }
    checkMcBlock(ctx, decl.blockState, decl.span);
    mcOverrides.set(decl.targetId, decl.blockState);
  }
  const byId = <T extends { readonly id: string }>(a: T, b: T): number => compareText(a.id, b.id);
  const zones: CompiledZone[] = unit.zones.map((z) => {
    checkUniqueId(ctx, seenIds, z.id, z.span);
    checkParentValid(ctx, z.parent, z.id, z.span);
    const bounds = validateBoxBounds(ctx, z);
    const obb = buildObbFromBox(bounds.min, bounds.max);
    const aabb = obbToAabb(obb);
    const compiled = z.schema
      ? compilePropsAgainstSchema(ctx, z.schema, 'volume', z.props, z.span)
      : { canonicalSchema: undefined, props: Object.freeze({}) };
    return Object.freeze({
      id: z.id,
      ...(compiled.canonicalSchema ? { schema: compiled.canonicalSchema } : {}),
      min: aabb.min,
      max: aabb.max,
      obb,
      enclosure: z.enclosure,
      ...(z.shape ? { shape: z.shape } : {}),
      ...(z.parent ? { parent: z.parent } : {}),
      props: compiled.props,
    });
  });
  const schemas = new Set(unit.schemas);
  if (unit.unitKind === 'structure')
    for (const imp of unit.imports)
      for (const schema of options.importedUnits?.[imp.path]?.schemas ?? [])
        if (schema.exported && schema.capability) schemas.add(schema);
  const document: HooksDocument = Object.freeze({
    schemaVersion: HOOKS_DOCUMENT_SCHEMA_VERSION,
    assetId: unit.id,
    schemas: Object.freeze([...schemas].sort(byId)),
    anchors: Object.freeze(compileAnchors(ctx, seenIds, mcOverrides).sort(byId)),
    volumes: Object.freeze(
      unit.volumes.map((v) => compileVolume(ctx, v, seenIds, mcOverrides)).sort(byId),
    ),
    cues: Object.freeze(unit.cues.map((c) => compileCue(ctx, c, seenIds)).sort(byId)),
    meta: Object.freeze(unit.meta.map((m) => compileMeta(ctx, m, seenIds)).sort(byId)),
    zones: Object.freeze(zones.sort(byId)),
  });
  return Object.freeze({
    ok: ctx.diagnostics.length === 0,
    document,
    diagnostics: Object.freeze(rootDiagnostics(ctx.diagnostics)),
  });
};
