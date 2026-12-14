import { attachmentLayout } from './ambientDesign';
import { bindAmbienceRules } from './ambienceRules';
import { presetLabel } from '../presetDesignName';
import { standardSpecifier } from '../../project/stdlib/defaults';
import type { TypedDesign } from '../../project/program/syntax/schemas';
import { createRecordScope, type RecordScope } from '../../project/stdlib/records';
import {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  type AmbienceAcousticSpace,
  type AmbienceEmitterShape,
  type AmbiencePresetId,
  type WorldAmbienceLayerWire,
} from '../../../../../packages/library/sdk/spec/ambience';
import { AMBIENT_STAGE_BITS } from '../../../../../packages/library/sdk/spec/ambient';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr, AshfoxStatement } from '../../project/program/syntax/blockAst';
import { registerImportAlias } from '../../project/program/syntax/blockLowering';
import type { SourceSpan } from '../../project/source/contract';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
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
  readonly exclusiveRoles: ReadonlySet<string>;
  readonly layout: Extract<TypedDesign, { schema: 'sound_layout' }>['value'];
  readonly selections: ReturnType<typeof bindAmbienceRules>['selections'];
  readonly imports: Readonly<Record<string, string>>;
  readonly presets: Readonly<Record<AmbiencePresetId, AmbiencePresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbiencePropRule[]>>;
  readonly lightPresets: Readonly<Record<string, AmbiencePresetId>>;
  readonly structureSpaceRules: Readonly<Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>>>;
  readonly structureRoleRules: Readonly<Record<string, AmbiencePresetId>>;
  readonly biomeRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly areaKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly settlementKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly waterRules: AmbienceWaterRuleSet;
  readonly weatherRules: Readonly<Record<string, AmbiencePresetId>>;
}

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
const parseStageMask = (
  stages: readonly string[],
  file: string,
  label: string,
  span: SourceSpan,
): number => {
  let mask = 0;
  for (const part of stages) {
    const bit = stageBits[part];
    if (!Number.isInteger(bit) || part === 'all')
      failWorld(file, span, `${label} stage token`, part);
    mask |= bit;
  }
  return mask;
};

const readImports = (
  statements: readonly AshfoxStatement[],
  file: string,
): Readonly<Record<string, string>> => {
  const aliases = new Set<string>();
  const out: Record<string, string> = Object.create(null);
  for (const stmt of statements) {
    if (stmt.kind !== 'import') continue;
    if (!isVirtualLibrarySpecifier(stmt.path) || stmt.path.split('/')[1] !== 'sound') {
      failWorld(file, stmt.span, 'standard sound import specifier', stmt.path);
    }
    registerImportAlias(aliases, stmt, file, failWorld);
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
  const stageMask = parseStageMask(stages, file, name, ZERO_SPAN);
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
  name: string,
  design: Extract<TypedDesign, { schema: 'ambience_preset' }>,
  imports: Readonly<Record<string, string>>,
  file: string,
): AmbiencePresetSpec => {
  const id = presetLabel(name);
  const layers = Object.freeze(
    design.value.layers.map((layer) => resolveLayer(layer, imports, file, name)),
  );
  if (!layers.length) failWorld(file, ZERO_SPAN, name + '.layers non-empty', '[]');
  const stageMask = layers.reduce((mask, layer) => mask | layer.stageMask, 0);
  return Object.freeze({ id, layers, stageMask });
};

const ruleComponents = (
  raw: string,
  count: number,
  file: string,
  span: SourceSpan,
  label: string,
) => {
  const parts = raw.split(':');
  const preset = parts[0]!;
  if (parts.length !== count || parts.some((part) => !part.trim()))
    return failWorld(
      file,
      span,
      `${label} with ${count} nonempty colon-separated components starting with a preset`,
      raw,
    );
  return { preset, parts };
};

const parsePropEntry = (
  raw: string,
  file: string,
  propId: string,
  span: SourceSpan,
): AmbiencePropRule => {
  const label = 'PropRules.' + propId;
  const { preset, parts } = ruleComponents(raw, 2, file, span, label);
  const coords = parts[1]!.split(',');
  if (coords.length !== 3 || coords.some((n) => !n.trim() || !Number.isFinite(Number(n))))
    return failWorld(file, span, label + ' finite vec3 offset', raw);
  const offset: Vec3 = [Number(coords[0]), Number(coords[1]), Number(coords[2])];
  return Object.freeze({ preset, offset });
};

const parsePropRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): Readonly<Record<string, readonly AmbiencePropRule[]>> => {
  const out: Record<string, readonly AmbiencePropRule[]> = {};
  for (const [propId, expr] of fields) {
    if (!isWorldPropAsset(propId)) failWorld(file, expr.span, 'WORLD_PROP_CATALOG id', propId);
    const raw = readStr(fields, propId, file, 'props attachments');
    out[propId] = Object.freeze(
      raw.split('|').map((item) => parsePropEntry(item.trim(), file, propId, expr.span)),
    );
  }
  return Object.freeze(out);
};

const parseStructureRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const structureSpaceRules: Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>> = {};
  const lightPresets: Record<string, AmbiencePresetId> = Object.create(null);
  const structureRoleRules: Record<string, AmbiencePresetId> = {};
  for (const [key, expr] of fields) {
    const preset = readStr(fields, key, file, 'structures attachments');
    if (key.startsWith('light_')) lightPresets[key.slice('light_'.length)] = preset;
    else if (key.startsWith('space_')) {
      const space = key.slice('space_'.length);
      if (!isAmbienceSpace(space)) failWorld(file, expr.span, 'AcousticSpace', space);
      structureSpaceRules[space as AmbienceAcousticSpace] = preset as AmbiencePresetId;
    } else if (key.startsWith('role_')) {
      structureRoleRules[key.slice('role_'.length)] = preset as AmbiencePresetId;
    } else {
      failWorld(file, expr.span, 'StructureRules key light_*, space_* or role_*', key);
    }
  }
  return {
    lightPresets: Object.freeze(lightPresets),
    structureSpaceRules: Object.freeze(structureSpaceRules),
    structureRoleRules: Object.freeze(structureRoleRules),
  };
};

const parseAreaList = (
  raw: string,
  file: string,
  label: string,
  span: SourceSpan,
): readonly AmbienceAreaRuleEntry[] => {
  // Each AreaRules key owns one region and geometry. Only stages vary within a preset.
  const masks = new Map<AmbiencePresetId, number>();
  for (const item of raw.split('|')) {
    const { preset, parts } = ruleComponents(item.trim(), 2, file, span, label);
    const stages = parts[1]!.split(',').map((stage) => stage.trim());
    masks.set(preset, (masks.get(preset) ?? 0) | parseStageMask(stages, file, label, span));
  }
  return Object.freeze(
    Array.from(masks, ([preset, stageMask]) => Object.freeze({ preset, stageMask })),
  );
};

const parseAreaRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const areaKindRules: Record<string, readonly AmbienceAreaRuleEntry[]> = {};
  for (const [key, expr] of fields) {
    const entries = parseAreaList(
      readStr(fields, key, file, 'areas attachments'),
      file,
      `AreaRules.${key}`,
      expr.span,
    );
    if (!key.startsWith('area_')) failWorld(file, expr.span, 'AreaRules key area_*', key);
    areaKindRules[key.slice('area_'.length)] = entries;
  }
  return Object.freeze(areaKindRules);
};

const parseWaterRule = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
): AmbienceWaterRule => {
  const raw = readStr(fields, key, file, 'water attachments');
  const span = fields.get(key)!.span;
  const label = 'WaterRules.' + key;
  const { preset, parts } = ruleComponents(raw, 3, file, span, label);
  const shape = parts[1]!;
  const minFlow = Number(parts[2]);
  if (!isAmbienceShape(shape) || !Number.isFinite(minFlow) || minFlow < 0)
    return failWorld(file, span, label + ' "<preset>:<shape>:<minFlow>"', raw);
  return Object.freeze({ preset, shape, minFlow });
};

const parseWaterRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): AmbienceWaterRuleSet => {
  const remaining = new Map(fields);
  const take = (key: string) => {
    const rule = parseWaterRule(remaining, key, file);
    remaining.delete(key);
    return rule;
  };
  const rules = Object.freeze({
    riverHighFlow: take('river_high_flow'),
    riverLowFlow: take('river_low_flow'),
    waterfall: take('waterfall'),
    lake: take('lake'),
    oceanShore: take('ocean_shore'),
  });
  for (const [key, expr] of remaining) failWorld(file, expr.span, 'known WaterRules field', key);
  return rules;
};

const requireDesign = (
  presets: ResolvedWorldAmbience['presets'],
  designs: ReadonlyMap<string, ReadonlyMap<string, AshfoxExpr>>,
  name: string,
  file: string,
): ReadonlyMap<string, AshfoxExpr> => {
  const fields = designs.get(name);
  if (!fields) failWorld(file, ZERO_SPAN, `exported design ${name}`, 'missing');
  for (const [key, expr] of fields!) {
    const raw = readStr(fields!, key, file, name);
    for (const item of raw.split('|')) {
      const id = item.trim().split(':')[0]!;
      if (!Object.hasOwn(presets, id))
        failWorld(file, expr.span, name + '.' + key + ' ambience preset', id, Object.keys(presets));
    }
  }
  return fields!;
};

const parseAmbienceModule = (
  scope: RecordScope,
  modulePath: string,
  extra?: import('../../project/stdlib/records').RecordEntry<'ambience_rules'>,
): ResolvedWorldAmbience => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'module with typed presets', 'missing');
  const imports = readImports(unit.statements, modulePath);
  const { designs } = unit;
  const presets: Record<string, AmbiencePresetSpec> = Object.create(null);
  const sources = new Map([[modulePath, imports]]);
  for (const row of scope.records.all('ambience_preset')) {
    const voices =
      sources.get(row.file) ?? readImports(scope.module(row.file)!.statements, row.file);
    sources.set(row.file, voices);
    const preset = parsePresetDesign(row.id, row, voices, row.file);
    if (Object.hasOwn(presets, preset.id))
      failWorld(
        row.file,
        scope.module(row.file)!.spans.get(row.id)!,
        'unique ambience preset label',
        preset.id,
      );
    presets[preset.id] = preset;
  }
  const layout = attachmentLayout(scope.records.all('sound_layout'), modulePath);
  const rules = (name: string) => requireDesign(presets, designs, name, modulePath);
  const structure = parseStructureRules(rules(layout.structures), modulePath);
  const area = parseAreaRules(rules(layout.areas), modulePath);
  return Object.freeze({
    imports,
    presets: Object.freeze(presets),
    propRules: parsePropRules(rules(layout.props), modulePath),
    ...structure,
    exclusiveRoles: new Set(layout.exclusive),
    layout,
    areaKindRules: area,
    ...bindAmbienceRules(scope, modulePath, extra, presets),
    waterRules: parseWaterRules(rules(layout.water), modulePath),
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
  records?: RecordScope | Iterable<string>,
  ruleList?: string,
): {
  readonly ambience: ResolvedWorldAmbience;
  readonly modulePath: string;
} => {
  const specifier = standardSpecifier(readSource, 'ambience');
  const modulePath = virtualLibraryLogicalPath(specifier);
  const source = readSource(modulePath);
  if (source === undefined) {
    return failWorldImport(entryPath, ZERO_SPAN, 'workspace ambience module', specifier);
  }
  if (records) {
    const scope =
      'records' in records ? records : createRecordScope(records, readSource, failWorld);
    return {
      ambience: parseAmbienceModule(
        scope,
        modulePath,
        ruleList
          ? scope.records.get('ambience_rules', { file: entryPath, id: ruleList })
          : undefined,
      ),
      modulePath,
    };
  }
  const cacheKey = `${modulePath}\0${source}`;
  const cached = AMBIENCE_CACHE.get(cacheKey);
  if (cached) return { ambience: cached, modulePath };
  const ambience = parseAmbienceModule(
    createRecordScope([modulePath], readSource, failWorld),
    modulePath,
  );
  if (AMBIENCE_CACHE.size >= MAX_AMBIENCE_CACHE_ENTRIES) AMBIENCE_CACHE.clear();
  AMBIENCE_CACHE.set(cacheKey, ambience);
  return { ambience, modulePath };
};
