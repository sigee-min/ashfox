import { standardSpecifier } from '../../project/stdlib/defaults';
import {
  AMBIENT_STAGE_BITS,
  type AmbientPresetId,
  type AmbientVolumePreset,
  type WorldAmbientPreset,
} from '../../../../../packages/library/sdk/spec/ambient';
import {
  createRecordScope,
  type RecordScope,
  type RecordEntry,
} from '../../project/stdlib/records';
import { presetLabel } from '../presetDesignName';
import { resolveWeather, orderedRecords } from './weather';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { SourceFailureError } from '../../project/source/failure';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { isWorldPropAsset } from './village/propCatalog';
const STAGE_TOKENS: Readonly<Record<string, number>> = {
  day: AMBIENT_STAGE_BITS.day,
  dusk: AMBIENT_STAGE_BITS.dusk,
  night: AMBIENT_STAGE_BITS.night,
};
const ZERO_POS = { offset: 0, line: 1, column: 1 } as const;
const ZERO_SPAN: SourceSpan = { start: ZERO_POS, end: ZERO_POS };

export interface AmbientPresetSpec extends WorldAmbientPreset {
  readonly motion: { readonly initSpeedY: number; readonly spreadSpeed: number };
  readonly weather: string;
  readonly requiresRadius: boolean;
  readonly attachLight: boolean;
  readonly height: number;
  readonly surface: boolean;
  readonly id: AmbientPresetId;
  readonly stageMask: number;
}

export interface AmbientPropRule {
  readonly preset: AmbientPresetId;
  readonly offset: Vec3;
}

export type AmbientAreaKind = string;

export interface AmbientAreaRule {
  readonly kind: AmbientAreaKind;
  readonly preset: AmbientVolumePreset;
  readonly stageMask: number;
}

export interface ResolvedWorldAmbient {
  readonly presets: Readonly<Record<AmbientPresetId, AmbientPresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbientPropRule[]>>;
  readonly structureChimneyPreset: AmbientPresetId;
  readonly areaRules: readonly AmbientAreaRule[];
  readonly boostedRoles: ReadonlySet<string>;
  readonly layout: RecordEntry<'particle_layout'>['value'];
  readonly weather: ReturnType<typeof resolveWeather>;
}

const parseStageMask = (raw: string, file: string, label: string): number => {
  let mask = 0;
  for (const part of raw.split(',').map((s) => s.trim())) {
    const bit = STAGE_TOKENS[part];
    if (!bit) failWorld(file, ZERO_SPAN, `${label} stage token (day|dusk|night)`, part || raw);
    mask |= bit;
  }
  return mask;
};

const readStr = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
  design: string,
): string => {
  const expr = fields.get(key);
  if (!expr || expr.kind !== 'string') {
    return failWorld(
      file,
      expr?.span ?? ZERO_SPAN,
      `${design}.${key} string`,
      expr?.kind ?? 'missing',
    );
  }
  return expr.value;
};

const projectEffect = (row: RecordEntry<'ambient_effect'>): AmbientPresetSpec => {
  const v = row.value;
  return Object.freeze({
    id: presetLabel(row.id) as AmbientPresetId,
    motion: { initSpeedY: v.initial_speed ?? 0, spreadSpeed: v.spread ?? 0 },
    weather: v.condition ?? '',
    requiresRadius: v.requires_radius ?? false,
    attachLight: v.attach_light ?? false,
    height: v.height,
    surface: v.surface ?? false,
    spawnRate: v.spawn_rate,
    lifetime: v.lifetime,
    sizeStart: v.size_start,
    sizeEnd: v.size_end,
    colorStart: v.color_start.toLowerCase(),
    colorEnd: v.color_end.toLowerCase(),
    alphaStart: v.alpha_start,
    alphaEnd: v.alpha_end,
    blend: v.blend,
    buoyancy: v.buoyancy,
    drag: v.drag,
    windCoupling: v.wind_coupling,
    curlStrength: v.curl_strength,
    lit: v.lit,
    emissiveGain: v.emissive_gain,
    softFade: v.soft_fade,
    stageMask: parseStageMask(v.stages.join(','), row.file, row.id),
    sprite: v.sprite,
  });
};

const parsePropEntry = (
  presets: ResolvedWorldAmbient['presets'],
  raw: string,
  file: string,
  propId: string,
): AmbientPropRule => {
  const [preset, coords] = raw.split(':');
  if (!preset || !Object.hasOwn(presets, preset) || !coords) {
    failWorld(file, ZERO_SPAN, `PropRules.${propId} "<preset>:x,y,z"`, raw);
  }
  const parts = coords.split(',').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    failWorld(file, ZERO_SPAN, `PropRules.${propId} finite vec3 offset`, coords);
  }
  const offset: Vec3 = [parts[0]!, parts[1]!, parts[2]!];
  return Object.freeze({ preset: preset as AmbientPresetId, offset });
};

const parsePropRules = (
  presets: ResolvedWorldAmbient['presets'],
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, readonly AmbientPropRule[]>> => {
  const out: Record<string, readonly AmbientPropRule[]> = {};
  for (const [propId, expr] of fields) {
    if (!isWorldPropAsset(propId)) {
      failWorld(file, expr.span, 'WORLD_PROP_CATALOG id', propId);
    }
    const raw = readStr(fields, propId, file, 'object attachments');
    out[propId] = Object.freeze(
      raw.split('|').map((item) => parsePropEntry(presets, item.trim(), file, propId)),
    );
  }
  return Object.freeze(out);
};

const parseAreaRules = (
  presets: ResolvedWorldAmbient['presets'],
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): readonly AmbientAreaRule[] => {
  const out: AmbientAreaRule[] = [];
  for (const kind of fields.keys()) {
    const raw = readStr(fields, kind, file, 'region attachments');
    const [preset, stages] = raw.split(':');
    if (
      !preset ||
      !Object.hasOwn(presets, preset) ||
      presets[preset as AmbientPresetId].requiresRadius ||
      !stages
    ) {
      failWorld(file, ZERO_SPAN, `AreaRules.${kind} "<preset>:<stages>"`, raw);
    }
    out.push(
      Object.freeze({
        kind,
        preset: preset as AmbientVolumePreset,
        stageMask: parseStageMask(stages, file, `AreaRules.${kind}`),
      }),
    );
  }
  return Object.freeze(out);
};

const requireDesign = (
  designs: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  name: string,
  file: string,
): ReadonlyMap<string, AshfoxExpr> => {
  const fields = designs.get(name);
  if (!fields) failWorld(file, ZERO_SPAN, `exported design ${name}`, 'missing');
  return fields!;
};

export const attachmentLayout = <V>(
  entries: readonly { readonly file: string; readonly value: V }[],
  file: string,
): V => {
  const rows = entries.filter((r) => r.file === file);
  if (rows.length !== 1)
    return failWorld(file, ZERO_SPAN, 'one attachment layout', String(rows.length));
  return rows[0]!.value;
};
const parseAmbientModule = (scope: RecordScope, modulePath: string): ResolvedWorldAmbient => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'ambient records', 'missing');
  const { designs } = unit;
  const presets: Record<AmbientPresetId, AmbientPresetSpec> = Object.create(null);
  for (const row of orderedRecords(scope, scope.records.all('ambient_effect'), modulePath)) {
    const effect = projectEffect(row);
    if (Object.hasOwn(presets, effect.id))
      failWorld(row.file, scope.module(row.file)!.spans.get(row.id)!, 'unique effect', effect.id);
    presets[effect.id] = effect;
  }
  const layout = attachmentLayout(scope.records.all('particle_layout'), modulePath);
  const structureFields = requireDesign(designs, layout.structures, modulePath);
  const chimneyPreset = readStr(structureFields, 'chimney', modulePath, 'building attachments');
  if (!Object.hasOwn(presets, chimneyPreset)) {
    failWorld(modulePath, ZERO_SPAN, 'StructureRules.chimney ambient preset', chimneyPreset);
  }
  return Object.freeze({
    presets: Object.freeze(presets),
    propRules: parsePropRules(
      presets,
      requireDesign(designs, layout.props, modulePath),
      modulePath,
    ),
    boostedRoles: new Set(layout.boosted),
    layout,
    structureChimneyPreset: chimneyPreset as AmbientPresetId,
    areaRules: parseAreaRules(
      presets,
      requireDesign(designs, layout.areas, modulePath),
      modulePath,
    ),
    weather: resolveWeather(scope, presets, modulePath),
  });
};

const AMBIENT_CACHE = new Map<string, ResolvedWorldAmbient>();
const MAX_AMBIENT_CACHE_ENTRIES = 4;

/**
 * Resolves the implicit `std/core/vfx/ambient` module into one typed `ResolvedWorldAmbient`
 * compile input (all 12 presets plus prop, structure, area and weather attachment rules).
 */
export const resolveWorldAmbient = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  scope?: RecordScope,
): { readonly ambient: ResolvedWorldAmbient; readonly modulePath: string } => {
  const specifier = standardSpecifier(readSource, 'ambient');
  const modulePath = virtualLibraryLogicalPath(specifier);
  const source = readSource(modulePath);
  if (source === undefined) {
    return failWorldImport(entryPath, ZERO_SPAN, 'workspace ambient module', specifier);
  }
  if (scope) return { ambient: parseAmbientModule(scope, modulePath), modulePath };
  const cacheKey = `${modulePath}\0${source}`;
  const cached = AMBIENT_CACHE.get(cacheKey);
  if (cached) return { ambient: cached, modulePath };
  let records: RecordScope;
  try {
    records = createRecordScope([modulePath], readSource, failWorld);
  } catch (error) {
    if (!(error instanceof SourceFailureError)) throw error;
    return failWorld(
      modulePath,
      error.diagnostics[0]?.location?.span ?? ZERO_SPAN,
      'valid ambient module source',
      error.message,
    );
  }
  const ambient = parseAmbientModule(records, modulePath);
  if (AMBIENT_CACHE.size >= MAX_AMBIENT_CACHE_ENTRIES) AMBIENT_CACHE.clear();
  AMBIENT_CACHE.set(cacheKey, ambient);
  return { ambient, modulePath };
};
