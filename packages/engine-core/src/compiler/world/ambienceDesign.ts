import {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  AMBIENCE_PRESET_IDS,
  type AmbienceAcousticSpace,
  type AmbienceEmitterShape,
  type AmbiencePresetId,
  type WorldAmbienceLayerWire,
} from '../../../../../packages/library/sdk/spec/ambience';
import { AMBIENT_STAGE_BITS } from '../../../../../packages/library/sdk/spec/ambient';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr, AshfoxStatement } from '../../project/program/syntax/blockAst';
import { parseAshfoxTokens } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { lexProgramSource } from '../../project/program/syntax/lex';
import type { SourceSpan } from '../../project/source/contract';
import {
  WORLD_AMBIENCE_STD_MODULE,
  isVirtualLibrarySpecifier,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { isWorldPropAsset } from './village/propCatalog';

const STAGE_TOKENS: Readonly<Record<string, number>> = {
  dawn: AMBIENT_STAGE_BITS.dawn,
  noon: AMBIENT_STAGE_BITS.noon,
  golden_hour: AMBIENT_STAGE_BITS.golden_hour,
  day: AMBIENT_STAGE_BITS.day,
  dusk: AMBIENT_STAGE_BITS.dusk,
  night: AMBIENT_STAGE_BITS.night,
};
const ZERO_POS = { offset: 0, line: 1, column: 1 } as const;
const ZERO_SPAN: SourceSpan = { start: ZERO_POS, end: ZERO_POS };

export interface AmbienceLayerSpec extends WorldAmbienceLayerWire {
  readonly moduleSpecifier: string;
  readonly voice: string;
}

export interface AmbiencePresetSpec {
  readonly id: AmbiencePresetId;
  readonly layers: readonly AmbienceLayerSpec[];
  /** Union of all layer stage masks. */
  readonly stageMask: number;
}

export interface AmbiencePropRule {
  readonly preset: AmbiencePresetId;
  readonly offset: Vec3;
}

export interface AmbienceAreaRuleEntry {
  readonly preset: AmbiencePresetId;
  readonly stageMask: number;
}

export interface AmbienceWaterRule {
  readonly preset: AmbiencePresetId;
  readonly shape: AmbienceEmitterShape;
  readonly minFlow: number;
}

export interface AmbienceWaterRuleSet {
  readonly riverHighFlow: AmbienceWaterRule;
  readonly riverLowFlow: AmbienceWaterRule;
  readonly waterfall: AmbienceWaterRule;
  readonly lake: AmbienceWaterRule;
  readonly oceanShore: AmbienceWaterRule;
}

export interface ResolvedWorldAmbience {
  readonly imports: Readonly<Record<string, string>>;
  readonly presets: Readonly<Record<AmbiencePresetId, AmbiencePresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbiencePropRule[]>>;
  readonly structureSpaceRules: Readonly<Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>>>;
  readonly structureRoleRules: Readonly<Record<string, AmbiencePresetId>>;
  readonly biomeRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly areaKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly settlementKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly waterRules: AmbienceWaterRuleSet;
  readonly weatherRules: Readonly<Record<string, AmbiencePresetId>>;
}

const presetDesignName = (id: AmbiencePresetId): string =>
  id
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

const isAmbiencePresetId = (value: string): value is AmbiencePresetId =>
  (AMBIENCE_PRESET_IDS as readonly string[]).includes(value);

const isAmbienceSpace = (value: string): value is AmbienceAcousticSpace =>
  (AMBIENCE_ACOUSTIC_SPACES as readonly string[]).includes(value);

const isAmbienceShape = (value: string): value is AmbienceEmitterShape =>
  (AMBIENCE_EMITTER_SHAPES as readonly string[]).includes(value);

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

const parseStageMask = (raw: string, file: string, label: string): number => {
  let mask = 0;
  for (const part of raw.split(',').map((s) => s.trim())) {
    const bit = STAGE_TOKENS[part];
    if (!bit) failWorld(file, ZERO_SPAN, `${label} stage token`, part || raw);
    mask |= bit;
  }
  return mask;
};

const parseModuleImports = (
  statements: readonly AshfoxStatement[],
  file: string,
): Readonly<Record<string, string>> => {
  const out: Record<string, string> = {};
  for (const stmt of statements) {
    if (stmt.kind !== 'import') continue;
    if (!isVirtualLibrarySpecifier(stmt.path) || !stmt.path.startsWith('std/sound/')) {
      failWorld(file, stmt.span, 'std/sound/* import specifier', stmt.path);
    }
    out[stmt.alias] = stmt.path;
  }
  return Object.freeze(out);
};

const parseInterval = (
  raw: string,
  file: string,
  label: string,
): readonly [number, number] | undefined => {
  if (raw === 'loop') return undefined;
  const [aStr, bStr, extra] = raw.split('..');
  const minS = Number(aStr);
  const maxS = Number(bStr);
  if (
    extra !== undefined ||
    !Number.isFinite(minS) ||
    !Number.isFinite(maxS) ||
    minS <= 0 ||
    minS >= maxS
  ) {
    failWorld(file, ZERO_SPAN, `${label} "loop" or "<min>..<max>"`, raw);
  }
  return Object.freeze([minS, maxS] as const);
};

const parseRadiusPair = (raw: string, file: string, label: string): readonly [number, number] => {
  const [innerStr, outerStr, extra] = raw.split('-');
  const inner = Number(innerStr);
  const outer = Number(outerStr);
  if (
    extra !== undefined ||
    !Number.isFinite(inner) ||
    !Number.isFinite(outer) ||
    inner <= 0 ||
    inner >= outer
  ) {
    failWorld(file, ZERO_SPAN, `${label} "<inner>-<outer>"`, raw);
  }
  return [inner, outer];
};

const parseWeatherPair = (raw: string, file: string, label: string): readonly [number, number] => {
  const [rainStr, windStr, extra] = raw.split(',');
  const rain = Number(rainStr);
  const wind = Number(windStr);
  if (
    extra !== undefined ||
    !Number.isFinite(rain) ||
    !Number.isFinite(wind) ||
    rain < 0 ||
    wind < 0
  ) {
    failWorld(file, ZERO_SPAN, `${label} "<rain>,<wind>"`, raw);
  }
  return [rain, wind];
};

const parseLayer = (
  raw: string,
  imports: Readonly<Record<string, string>>,
  file: string,
  designName: string,
): AmbienceLayerSpec => {
  const parts = raw.split(':');
  if (parts.length !== 6) {
    failWorld(file, ZERO_SPAN, `${designName} 6-field layer spec`, raw);
  }
  const [voiceRef, gainStr, radiiStr, stagesStr, weatherStr, modeStr] = parts;
  const [alias, voice, extra] = voiceRef!.split('.');
  const moduleSpecifier = alias ? imports[alias] : undefined;
  if (!alias || !voice || extra !== undefined || !moduleSpecifier) {
    failWorld(file, ZERO_SPAN, `${designName} imported "<alias>.<voice>"`, voiceRef!);
  }
  const gain = Number(gainStr);
  if (!Number.isFinite(gain) || gain <= 0 || gain > 1) {
    failWorld(file, ZERO_SPAN, `${designName} gain in (0, 1]`, gainStr!);
  }
  const [innerRadius, outerRadius] = parseRadiusPair(radiiStr!, file, `${designName}.radii`);
  const stageMask = parseStageMask(stagesStr!, file, `${designName}.stages`);
  const [rainCoupling, windCoupling] = parseWeatherPair(weatherStr!, file, `${designName}.weather`);
  const intervalS = parseInterval(modeStr!, file, `${designName}.mode`);
  return Object.freeze({
    moduleSpecifier: moduleSpecifier!,
    voice: voice!,
    sound: `ambience/${alias}/${voice}`,
    gain,
    innerRadius,
    outerRadius,
    stageMask,
    rainCoupling,
    windCoupling,
    ...(intervalS ? { intervalS } : {}),
  });
};

const parsePresetDesign = (
  id: AmbiencePresetId,
  fields: ReadonlyMap<string, AshfoxExpr>,
  imports: Readonly<Record<string, string>>,
  file: string,
): AmbiencePresetSpec => {
  const name = presetDesignName(id);
  const raw = readStr(fields, 'layers', file, name);
  const layers = Object.freeze(
    raw
      .split('|')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => parseLayer(entry, imports, file, name)),
  );
  if (layers.length === 0) failWorld(file, ZERO_SPAN, `${name}.layers non-empty`, raw);
  const stageMask = layers.reduce((mask, layer) => mask | layer.stageMask, 0);
  return Object.freeze({ id, layers, stageMask });
};

const parsePropEntry = (raw: string, file: string, propId: string): AmbiencePropRule => {
  const [preset, coords] = raw.split(':');
  if (!preset || !isAmbiencePresetId(preset) || !coords) {
    failWorld(file, ZERO_SPAN, `PropRules.${propId} "<preset>:x,y,z"`, raw);
  }
  const parts = coords.split(',').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    failWorld(file, ZERO_SPAN, `PropRules.${propId} finite vec3 offset`, coords);
  }
  const offset: Vec3 = [parts[0]!, parts[1]!, parts[2]!];
  return Object.freeze({ preset: preset as AmbiencePresetId, offset });
};

const parsePropRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, readonly AmbiencePropRule[]>> => {
  const out: Record<string, readonly AmbiencePropRule[]> = {};
  for (const [propId, expr] of fields) {
    if (!isWorldPropAsset(propId)) failWorld(file, expr.span, 'WORLD_PROP_CATALOG id', propId);
    const raw = readStr(fields, propId, file, 'PropRules');
    out[propId] = Object.freeze(
      raw.split('|').map((item) => parsePropEntry(item.trim(), file, propId)),
    );
  }
  return Object.freeze(out);
};

const parseStructureRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const structureSpaceRules: Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>> = {};
  const structureRoleRules: Record<string, AmbiencePresetId> = {};
  for (const [key, expr] of fields) {
    const preset = readStr(fields, key, file, 'StructureRules');
    if (!isAmbiencePresetId(preset)) {
      failWorld(file, expr.span, `StructureRules.${key} ambience preset`, preset);
    }
    if (key.startsWith('space_')) {
      const space = key.slice('space_'.length);
      if (!isAmbienceSpace(space)) failWorld(file, expr.span, 'AcousticSpace', space);
      structureSpaceRules[space as AmbienceAcousticSpace] = preset as AmbiencePresetId;
    } else if (key.startsWith('role_')) {
      structureRoleRules[key.slice('role_'.length)] = preset as AmbiencePresetId;
    } else {
      failWorld(file, expr.span, 'StructureRules key space_* or role_*', key);
    }
  }
  return {
    structureSpaceRules: Object.freeze(structureSpaceRules),
    structureRoleRules: Object.freeze(structureRoleRules),
  };
};

const parseAreaList = (
  raw: string,
  file: string,
  label: string,
): readonly AmbienceAreaRuleEntry[] =>
  Object.freeze(
    raw
      .split('|')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((entry) => {
        const [preset, stages] = entry.split(':');
        if (!preset || !isAmbiencePresetId(preset) || !stages) {
          failWorld(file, ZERO_SPAN, `${label} "<preset>:<stages>"`, entry);
        }
        return Object.freeze({
          preset: preset as AmbiencePresetId,
          stageMask: parseStageMask(stages, file, label),
        });
      }),
  );

const parseAreaRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const biomeRules: Record<string, readonly AmbienceAreaRuleEntry[]> = {};
  const areaKindRules: Record<string, readonly AmbienceAreaRuleEntry[]> = {};
  const settlementKindRules: Record<string, readonly AmbienceAreaRuleEntry[]> = {};
  for (const [key, expr] of fields) {
    const entries = parseAreaList(
      readStr(fields, key, file, 'AreaRules'),
      file,
      `AreaRules.${key}`,
    );
    if (key.startsWith('biome_')) biomeRules[key.slice('biome_'.length)] = entries;
    else if (key.startsWith('area_')) areaKindRules[key.slice('area_'.length)] = entries;
    else if (key.startsWith('settlement_')) {
      settlementKindRules[key.slice('settlement_'.length)] = entries;
    } else {
      failWorld(file, expr.span, 'AreaRules key biome_*|area_*|settlement_*', key);
    }
  }
  return {
    biomeRules: Object.freeze(biomeRules),
    areaKindRules: Object.freeze(areaKindRules),
    settlementKindRules: Object.freeze(settlementKindRules),
  };
};

const parseWaterRule = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
): AmbienceWaterRule => {
  const raw = readStr(fields, key, file, 'WaterRules');
  const [preset, shape, flowStr, extra] = raw.split(':');
  const minFlow = Number(flowStr);
  if (
    extra !== undefined ||
    !preset ||
    !isAmbiencePresetId(preset) ||
    !shape ||
    !isAmbienceShape(shape) ||
    !Number.isFinite(minFlow) ||
    minFlow < 0
  ) {
    failWorld(file, ZERO_SPAN, `WaterRules.${key} "<preset>:<shape>:<minFlow>"`, raw);
  }
  return Object.freeze({
    preset: preset as AmbiencePresetId,
    shape: shape as AmbienceEmitterShape,
    minFlow,
  });
};

const parseWaterRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): AmbienceWaterRuleSet =>
  Object.freeze({
    riverHighFlow: parseWaterRule(fields, 'river_high_flow', file),
    riverLowFlow: parseWaterRule(fields, 'river_low_flow', file),
    waterfall: parseWaterRule(fields, 'waterfall', file),
    lake: parseWaterRule(fields, 'lake', file),
    oceanShore: parseWaterRule(fields, 'ocean_shore', file),
  });

const parseWeatherRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, AmbiencePresetId>> => {
  const out: Record<string, AmbiencePresetId> = {};
  for (const [key, expr] of fields) {
    const preset = readStr(fields, key, file, 'WeatherRules');
    if (!isAmbiencePresetId(preset)) {
      failWorld(file, expr.span, `WeatherRules.${key} ambience preset`, preset);
    }
    out[key] = preset as AmbiencePresetId;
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

const parseAmbienceModule = (source: string, modulePath: string): ResolvedWorldAmbience => {
  const parsed = parseAshfoxTokens(lexProgramSource(source).tokens, source, modulePath);
  const diagnostic = parsed.diagnostics[0];
  if (diagnostic) {
    failWorld(modulePath, diagnostic.span, 'valid ambience module source', diagnostic.message);
  }
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module') failWorld(modulePath, ZERO_SPAN, 'module declaration', 'none');
  const imports = parseModuleImports(top!.block.statements, modulePath);
  const { designs } = extractExportedDesignData(top!.block.statements);
  const presets = {} as Record<AmbiencePresetId, AmbiencePresetSpec>;
  for (const id of AMBIENCE_PRESET_IDS) {
    presets[id] = parsePresetDesign(
      id,
      requireDesign(designs, presetDesignName(id), modulePath),
      imports,
      modulePath,
    );
  }
  const structure = parseStructureRules(
    requireDesign(designs, 'StructureRules', modulePath),
    modulePath,
  );
  const area = parseAreaRules(requireDesign(designs, 'AreaRules', modulePath), modulePath);
  return Object.freeze({
    imports,
    presets: Object.freeze(presets),
    propRules: parsePropRules(requireDesign(designs, 'PropRules', modulePath), modulePath),
    ...structure,
    ...area,
    waterRules: parseWaterRules(requireDesign(designs, 'WaterRules', modulePath), modulePath),
    weatherRules: parseWeatherRules(requireDesign(designs, 'WeatherRules', modulePath), modulePath),
  });
};

const AMBIENCE_CACHE = new Map<string, ResolvedWorldAmbience>();
const MAX_AMBIENCE_CACHE_ENTRIES = 4;

/**
 * Resolves the implicit `std/core/ambience/presets` module into one typed `ResolvedWorldAmbience`
 * compile input (all 22 presets plus prop, structure, area, water, and weather attachment rules).
 */
export const resolveWorldAmbience = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
): { readonly ambience: ResolvedWorldAmbience; readonly modulePath: string } => {
  const modulePath = virtualLibraryLogicalPath(WORLD_AMBIENCE_STD_MODULE);
  const source = readSource(modulePath);
  if (source === undefined) {
    return failWorldImport(
      entryPath,
      ZERO_SPAN,
      'workspace ambience module',
      WORLD_AMBIENCE_STD_MODULE,
    );
  }
  const cacheKey = `${modulePath}\0${source}`;
  const cached = AMBIENCE_CACHE.get(cacheKey);
  if (cached) return { ambience: cached, modulePath };
  const ambience = parseAmbienceModule(source, modulePath);
  if (AMBIENCE_CACHE.size >= MAX_AMBIENCE_CACHE_ENTRIES) AMBIENCE_CACHE.clear();
  AMBIENCE_CACHE.set(cacheKey, ambience);
  return { ambience, modulePath };
};
