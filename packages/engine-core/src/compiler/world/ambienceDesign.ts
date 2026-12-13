import type { TypedDesign } from '../../project/program/syntax/schemas';
import { parseFailureError } from '../../project/source/failure';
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
import { parseAshfoxProgram } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import type { SourceSpan } from '../../project/source/contract';
import {
  WORLD_AMBIENCE_STD_MODULE,
  isVirtualLibrarySpecifier,
  virtualLibraryLogicalPath,
} from '../../project/stdlib/resolve';
import { failWorld, failWorldImport } from '../../project/world/parseSpec';
import { isWorldPropAsset } from './village/propCatalog';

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

const stageBits: Readonly<Record<string, number>> = AMBIENT_STAGE_BITS;
const parseStageMask = (stages: readonly string[], file: string, label: string): number => {
  let mask = 0;
  for (const part of stages) {
    const bit = stageBits[part];
    if (!Number.isInteger(bit) || part === 'all')
      failWorld(file, ZERO_SPAN, `${label} stage token`, part);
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

type Preset = Extract<TypedDesign, { schema: 'ambience_preset' }>['value'];

const resolveLayer = (
  layer: Preset['layers'][number],
  imports: Readonly<Record<string, string>>,
  file: string,
  name: string,
): AmbienceLayerSpec => {
  const {
    sound,
    gain,
    radius: [innerRadius, outerRadius],
    weather: [rainCoupling, windCoupling],
    interval: intervalS,
    stages,
  } = layer;
  const [alias, voice] = sound.split('.');
  if (innerRadius <= 0 || innerRadius >= outerRadius)
    failWorld(file, ZERO_SPAN, name + ' increasing positive radii', String(layer.radius));
  if (rainCoupling < 0 || windCoupling < 0)
    failWorld(file, ZERO_SPAN, name + ' nonnegative weather', String(layer.weather));
  if (intervalS && (intervalS[0] <= 0 || intervalS[0] >= intervalS[1]))
    failWorld(file, ZERO_SPAN, name + ' increasing positive interval', String(intervalS));
  if (!stages.length) failWorld(file, ZERO_SPAN, name + ' nonempty stages', '[]');
  const stageMask = parseStageMask(stages, file, name);
  return Object.freeze({
    moduleSpecifier: imports[alias!]!,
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
  design: TypedDesign | undefined,
  imports: Readonly<Record<string, string>>,
  file: string,
): AmbiencePresetSpec => {
  const name = presetDesignName(id);
  if (design?.schema !== 'ambience_preset')
    return failWorld(file, ZERO_SPAN, name + ' : ambience_preset', design?.schema ?? 'missing');
  const layers = Object.freeze(
    design.value.layers.map((layer) => resolveLayer(layer, imports, file, name)),
  );
  if (!layers.length) failWorld(file, ZERO_SPAN, name + '.layers non-empty', '[]');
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
          stageMask: parseStageMask(
            stages.split(',').map((s) => s.trim()),
            file,
            label,
          ),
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
  const parsed = parseAshfoxProgram(source, modulePath);
  const diagnostic = parsed.diagnostics[0];
  if (diagnostic) {
    throw parseFailureError(modulePath, parsed.diagnostics);
  }
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module') failWorld(modulePath, ZERO_SPAN, 'module declaration', 'none');
  const imports = parseModuleImports(top!.block.statements, modulePath);
  const { designs, typedDesigns } = extractExportedDesignData(
    top!.block.statements,
    (design, check, span) =>
      failWorld(modulePath, span, `design check ${design}.${check} to resolve to true`, 'failed'),
    undefined,
    { unitKey: modulePath },
  );
  const presets = {} as Record<AmbiencePresetId, AmbiencePresetSpec>;
  for (const id of AMBIENCE_PRESET_IDS) {
    presets[id] = parsePresetDesign(
      id,
      typedDesigns.get(presetDesignName(id)),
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
): {
  readonly ambience: ResolvedWorldAmbience;
  readonly modulePath: string;
} => {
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
