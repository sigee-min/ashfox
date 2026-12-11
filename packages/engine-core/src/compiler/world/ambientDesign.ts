import {
  AMBIENT_BLEND_MODES,
  AMBIENT_PRESET_IDS,
  AMBIENT_STAGE_BITS,
  type AmbientBlendMode,
  type AmbientPresetId,
} from '../../../../../library/sdk/spec/ambient';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { decodeUnitNumber } from '../../project/program/syntax/blockLowering';
import { parseAshfoxTokens } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { WORLD_AMBIENT_STD_MODULE, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import type { SourceSpan } from '../../project/source/contract';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import type { VfxParticleShape } from '../../vfx/contract';
import { isWorldPropAsset } from './village/propCatalog';

const VALID_SPRITES: readonly VfxParticleShape[] = ['voxel_cube', 'shard', 'puff', 'cross_card'];
const STAGE_TOKENS: Readonly<Record<string, number>> = {
  day: AMBIENT_STAGE_BITS.day,
  dusk: AMBIENT_STAGE_BITS.dusk,
  night: AMBIENT_STAGE_BITS.night,
};
const ZERO_POS = { offset: 0, line: 1, column: 1 } as const;
const ZERO_SPAN: SourceSpan = { start: ZERO_POS, end: ZERO_POS };

export interface AmbientPresetSpec {
  readonly id: AmbientPresetId;
  readonly spawnRate: number;
  readonly lifetime: number;
  readonly sizeStart: number;
  readonly sizeEnd: number;
  readonly colorStart: string;
  readonly colorEnd: string;
  readonly alphaStart: number;
  readonly alphaEnd: number;
  readonly blend: AmbientBlendMode;
  readonly buoyancy: number;
  readonly drag: number;
  readonly windCoupling: number;
  readonly curlStrength: number;
  readonly lit: boolean;
  readonly emissiveGain: number;
  readonly softFade: number;
  readonly stageMask: number;
  readonly sprite: VfxParticleShape;
}

export interface AmbientPropRule {
  readonly preset: AmbientPresetId;
  readonly offset: Vec3;
}

export type AmbientAreaKind =
  'meadow' | 'riverbank' | 'sunlit_shaft' | 'deciduous_forest' | 'orchard_flower' | 'shoreline';

export type AmbientVolumePreset = Exclude<AmbientPresetId, 'chimney_smoke'>;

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
  readonly weatherRules: Readonly<Record<string, AmbientVolumePreset>>;
}

const presetDesignName = (id: AmbientPresetId): string =>
  id
    .split('_')
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('');

const isPresetId = (v: string): v is AmbientPresetId =>
  (AMBIENT_PRESET_IDS as readonly string[]).includes(v);

const parseStageMask = (raw: string, file: string, label: string): number => {
  let mask = 0;
  for (const part of raw.split(',').map((s) => s.trim())) {
    const bit = STAGE_TOKENS[part];
    if (!bit) failWorld(file, ZERO_SPAN, `${label} stage token (day|dusk|night)`, part || raw);
    mask |= bit;
  }
  return mask;
};

const readNum = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
  design: string,
): number => {
  const expr = fields.get(key);
  if (!expr || expr.kind !== 'number') {
    return failWorld(
      file,
      expr?.span ?? ZERO_SPAN,
      `${design}.${key} number`,
      expr?.kind ?? 'missing',
    );
  }
  const decoded = decodeUnitNumber(expr, 'any');
  if (!decoded.ok || !Number.isFinite(decoded.value)) {
    return failWorld(file, expr.span, `${design}.${key} finite number`, expr.unit);
  }
  return decoded.value;
};

const readColor = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
  design: string,
): string => {
  const expr = fields.get(key);
  if (!expr || expr.kind !== 'color') {
    return failWorld(
      file,
      expr?.span ?? ZERO_SPAN,
      `${design}.${key} color`,
      expr?.kind ?? 'missing',
    );
  }
  return expr.value.toLowerCase();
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

const readBool = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
  design: string,
): boolean => {
  const expr = fields.get(key);
  if (!expr || expr.kind !== 'boolean') {
    return failWorld(
      file,
      expr?.span ?? ZERO_SPAN,
      `${design}.${key} bool`,
      expr?.kind ?? 'missing',
    );
  }
  return expr.value;
};

const parsePresetDesign = (
  id: AmbientPresetId,
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): AmbientPresetSpec => {
  const name = presetDesignName(id);
  const blend = readStr(fields, 'blend', file, name);
  if (!(AMBIENT_BLEND_MODES as readonly string[]).includes(blend)) {
    failWorld(file, ZERO_SPAN, `${name}.blend in additive|alpha`, blend);
  }
  const sprite = readStr(fields, 'sprite', file, name);
  if (!(VALID_SPRITES as readonly string[]).includes(sprite)) {
    failWorld(file, ZERO_SPAN, `${name}.sprite in ${VALID_SPRITES.join('|')}`, sprite);
  }
  return Object.freeze({
    id,
    spawnRate: readNum(fields, 'spawn_rate', file, name),
    lifetime: readNum(fields, 'lifetime', file, name),
    sizeStart: readNum(fields, 'size_start', file, name),
    sizeEnd: readNum(fields, 'size_end', file, name),
    colorStart: readColor(fields, 'color_start', file, name),
    colorEnd: readColor(fields, 'color_end', file, name),
    alphaStart: readNum(fields, 'alpha_start', file, name),
    alphaEnd: readNum(fields, 'alpha_end', file, name),
    blend: blend as AmbientBlendMode,
    buoyancy: readNum(fields, 'buoyancy', file, name),
    drag: readNum(fields, 'drag', file, name),
    windCoupling: readNum(fields, 'wind_coupling', file, name),
    curlStrength: readNum(fields, 'curl_strength', file, name),
    lit: readBool(fields, 'lit', file, name),
    emissiveGain: readNum(fields, 'emissive_gain', file, name),
    softFade: readNum(fields, 'soft_fade', file, name),
    stageMask: parseStageMask(
      readStr(fields, 'stage_mask', file, name),
      file,
      `${name}.stage_mask`,
    ),
    sprite: sprite as VfxParticleShape,
  });
};

const parsePropEntry = (raw: string, file: string, propId: string): AmbientPropRule => {
  const [preset, coords] = raw.split(':');
  if (!preset || !isPresetId(preset) || !coords) {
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
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, readonly AmbientPropRule[]>> => {
  const out: Record<string, readonly AmbientPropRule[]> = {};
  for (const [propId, expr] of fields) {
    if (!isWorldPropAsset(propId)) {
      failWorld(file, expr.span, 'WORLD_PROP_CATALOG id', propId);
    }
    const raw = readStr(fields, propId, file, 'PropRules');
    out[propId] = Object.freeze(
      raw.split('|').map((item) => parsePropEntry(item.trim(), file, propId)),
    );
  }
  return Object.freeze(out);
};

const AREA_KINDS: readonly AmbientAreaKind[] = [
  'meadow',
  'riverbank',
  'sunlit_shaft',
  'deciduous_forest',
  'orchard_flower',
  'shoreline',
];

const parseAreaRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): readonly AmbientAreaRule[] => {
  const out: AmbientAreaRule[] = [];
  for (const kind of AREA_KINDS) {
    const raw = readStr(fields, kind, file, 'AreaRules');
    const [preset, stages] = raw.split(':');
    if (!preset || !isPresetId(preset) || preset === 'chimney_smoke' || !stages) {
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

const parseWeatherRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, AmbientVolumePreset>> => {
  const out: Record<string, AmbientVolumePreset> = {};
  for (const [weatherId, expr] of fields) {
    const preset = readStr(fields, weatherId, file, 'WeatherRules');
    if (!isPresetId(preset) || preset === 'chimney_smoke') {
      failWorld(file, expr.span, `WeatherRules.${weatherId} ambient preset`, preset);
    }
    out[weatherId] = preset as AmbientVolumePreset;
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

const parseAmbientModule = (source: string, modulePath: string): ResolvedWorldAmbient => {
  const parsed = parseAshfoxTokens(lexProgramSource(source).tokens, source, modulePath);
  const diagnostic = parsed.diagnostics[0];
  if (diagnostic) {
    failWorld(modulePath, diagnostic.span, 'valid ambient module source', diagnostic.message);
  }
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module') failWorld(modulePath, ZERO_SPAN, 'module declaration', 'none');
  const { designs } = extractExportedDesignData(top!.block.statements);
  const presets = {} as Record<AmbientPresetId, AmbientPresetSpec>;
  for (const id of AMBIENT_PRESET_IDS) {
    presets[id] = parsePresetDesign(
      id,
      requireDesign(designs, presetDesignName(id), modulePath),
      modulePath,
    );
  }
  const structureFields = requireDesign(designs, 'StructureRules', modulePath);
  const chimneyPreset = readStr(structureFields, 'chimney', modulePath, 'StructureRules');
  if (!isPresetId(chimneyPreset)) {
    failWorld(modulePath, ZERO_SPAN, 'StructureRules.chimney ambient preset', chimneyPreset);
  }
  return Object.freeze({
    presets: Object.freeze(presets),
    propRules: parsePropRules(requireDesign(designs, 'PropRules', modulePath), modulePath),
    structureChimneyPreset: chimneyPreset as AmbientPresetId,
    areaRules: parseAreaRules(requireDesign(designs, 'AreaRules', modulePath), modulePath),
    weatherRules: parseWeatherRules(requireDesign(designs, 'WeatherRules', modulePath), modulePath),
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
): { readonly ambient: ResolvedWorldAmbient; readonly modulePath: string } => {
  const modulePath = virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE);
  const source = readSource(modulePath);
  if (source === undefined) {
    return failWorldImport(
      entryPath,
      ZERO_SPAN,
      'workspace ambient module',
      WORLD_AMBIENT_STD_MODULE,
    );
  }
  const cacheKey = `${modulePath}\0${source}`;
  const cached = AMBIENT_CACHE.get(cacheKey);
  if (cached) return { ambient: cached, modulePath };
  const ambient = parseAmbientModule(source, modulePath);
  if (AMBIENT_CACHE.size >= MAX_AMBIENT_CACHE_ENTRIES) AMBIENT_CACHE.clear();
  AMBIENT_CACHE.set(cacheKey, ambient);
  return { ambient, modulePath };
};
