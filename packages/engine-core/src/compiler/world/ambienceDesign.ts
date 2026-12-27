import { resolveRoomProgram } from './roomProgram';
import * as attachments from './attachments';
import { bindAmbienceRules } from './ambienceRules';
import { presetLabel } from '../look/resolve';
import { presetScope, ZERO_SPAN } from './presetScope';
import type { TypedDesign } from '../../project/program/syntax/schemas';
import { type RecordScope } from '../../project/stdlib/records';
import {
  type AmbiencePresetId,
  type WorldAmbienceLayerWire,
} from '../../../../../packages/library/sdk/spec/ambience';
import type { AshfoxStatement } from '../../project/program/syntax/blockAst';
import { registerImportAlias } from '../../project/program/syntax/blockLowering';
import { isVirtualLibrarySpecifier } from '../../project/stdlib/resolve';
import { failWorld } from '../../project/world/failure';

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

export interface ResolvedWorldAmbience {
  readonly acoustics: ReturnType<typeof resolveRoomProgram>;
  readonly presets: Readonly<Record<AmbiencePresetId, AmbiencePresetSpec>>;
  readonly weatherRules: Readonly<Record<string, AmbiencePresetId>>;
}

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
  const stageMask = attachments.stageMaskFor(stages, file, name, ZERO_SPAN);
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

const parseAmbienceModule = (
  scope: RecordScope,
  acoustics: ResolvedWorldAmbience['acoustics'],
  modulePath: string,
  extra?: import('../../project/stdlib/records').RecordEntry<'ambience_rules'>,
): ResolvedWorldAmbience => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'module with typed presets', 'missing');
  const presets: Record<string, AmbiencePresetSpec> = Object.create(null);
  const sources = new Map([[modulePath, readImports(unit.statements, modulePath)]]);
  for (const row of scope.records.all('ambience_preset')) {
    const voices =
      sources.get(row.file) ?? readImports(scope.module(row.file)!.statements, row.file);
    sources.set(row.file, voices);
    const preset = parsePresetDesign(scope.records.binding(row), row, voices, row.file);
    if (Object.hasOwn(presets, preset.id))
      failWorld(
        row.file,
        scope.module(row.file)!.spans.get(row.id)!,
        'unique ambience preset label',
        preset.id,
      );
    presets[preset.id] = preset;
  }
  return Object.freeze({
    acoustics,
    presets: Object.freeze(presets),
    weatherRules: Object.freeze(bindAmbienceRules(scope, modulePath, extra)),
  });
};

export const resolveWorldAmbience = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  records?: RecordScope | Iterable<string>,
  ruleList?: string,
): {
  readonly ambience: ResolvedWorldAmbience;
  readonly modulePath: string;
} => {
  const { scope, modulePath } = presetScope('ambience', entryPath, readSource, records);
  const rules = ruleList
    ? scope.records.get('ambience_rules', { file: entryPath, id: ruleList })
    : undefined;
  return {
    ambience: parseAmbienceModule(scope, resolveRoomProgram(readSource), modulePath, rules),
    modulePath,
  };
};

/** Strips compiler-only module metadata from a resolved layer for the closed wire manifest. */
export const projectAmbienceLayerWire = (layer: AmbienceLayerSpec) => ({
  sound: layer.sound,
  gain: layer.gain,
  innerRadius: layer.innerRadius,
  outerRadius: layer.outerRadius,
  stageMask: layer.stageMask,
  rainCoupling: layer.rainCoupling,
  windCoupling: layer.windCoupling,
  ...(layer.intervalS ? { intervalS: layer.intervalS } : {}),
});
