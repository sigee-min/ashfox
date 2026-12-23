import { resolvePlants } from './flora/product';
import { resolveGrowth, type Growth } from './growth';
import { resolveDressingKits, type DressingKits } from './dressing/kits';
import { resolveFixtures, type FixtureCatalog } from './village/propCatalog';
import * as attachments from './attachments';
import { ZERO_SPAN } from './presetScope';
import {
  type AmbientPresetId,
  type AmbientVolumePreset,
} from '../../../../../packages/library/sdk/spec/ambient';
import { type RecordScope } from '../../project/stdlib/records';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { failWorld } from '../../project/world/failure';
import { resolveAmbientEffects, type AmbientEffects } from './ambientEffects';

export type AmbientAreaKind = string;

export interface AmbientAreaRule {
  readonly kind: AmbientAreaKind;
  readonly preset: AmbientVolumePreset;
  readonly stageMask: number;
}

export interface ResolvedWorldAmbient extends AmbientEffects {
  readonly growth: Growth;
  readonly plants: ReturnType<typeof resolvePlants>;
  readonly fixtures: FixtureCatalog;
  readonly kits: DressingKits;
  readonly areaRules: readonly AmbientAreaRule[];
}

const parseAreaRules = (
  presets: ResolvedWorldAmbient['presets'],
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): readonly AmbientAreaRule[] => {
  const out: AmbientAreaRule[] = [];
  for (const kind of fields.keys()) {
    const raw = attachments.readStr(fields, kind, file, 'region attachments');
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
        stageMask: attachments.stageMaskFor(stages, file, `AreaRules.${kind}`),
      }),
    );
  }
  return Object.freeze(out);
};

const parseAmbientModule = (
  scope: RecordScope,
  modulePath: string,
  effects: AmbientEffects,
): ResolvedWorldAmbient => {
  const { designs } = scope.module(modulePath)!;
  const rules = attachments.attachmentFields(designs, modulePath);
  const growth = resolveGrowth(scope);
  const fixtures = resolveFixtures(scope.records);
  return Object.freeze({
    ...effects,
    fixtures,
    growth,
    plants: resolvePlants(scope),
    kits: resolveDressingKits(scope.records, fixtures, growth),
    areaRules: parseAreaRules(effects.presets, rules(effects.layout.areas), modulePath),
  });
};

export const resolveWorldAmbient = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
): { readonly ambient: ResolvedWorldAmbient; readonly modulePath: string } => {
  const { ambient, modulePath, scope } = resolveAmbientEffects(entryPath, readSource, workspace);
  return { ambient: parseAmbientModule(scope, modulePath, ambient), modulePath };
};

/** Projects the canonical SDK environment payload directly from `std` ambient records. */
export const projectSdkEnvironment = (
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
) => {
  const { presets, weather } = resolveWorldAmbient(
    'environment.ashfox',
    readSource,
    workspace,
  ).ambient;
  return {
    effects: Object.fromEntries(
      Object.entries(presets).map(([id, { motion, weather: condition, requiresRadius }]) => [
        id,
        { motion, weather: condition, requiresRadius },
      ]),
    ),
    profiles: Object.fromEntries(
      Array.from(weather, ([id, { profile, impact, wetness, cloud, puddleLevel, rippleRate }]) => {
        const { response: _ignored, ...base } = profile as typeof profile & { response?: unknown };
        return [id, { ...base, impact, wetness, cloud, puddleLevel, rippleRate }];
      }),
    ),
  };
};
