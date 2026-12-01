import {
  CheckParser,
  designCheckValToParam,
  toDesignCheckVal,
  tokenizeCheck,
  type DesignCheckVal,
  type PendingSoundDesign,
} from './soundDesign';

export interface CrossSoundDesignUnit {
  readonly imports: readonly { readonly path: string; readonly alias: string }[];
  readonly designs?: Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
      >
    >
  >;
  readonly pendingDesigns?: readonly PendingSoundDesign[];
}

type SoundParamRecord = Record<
  string,
  { readonly value: number | string | boolean; readonly unit?: string }
>;

const cloneDesignsForUnit = (
  unit: CrossSoundDesignUnit,
): {
  readonly checkMap: Record<string, Record<string, DesignCheckVal>>;
  readonly outMap: Record<string, SoundParamRecord>;
} => {
  const checkMap: Record<string, Record<string, DesignCheckVal>> = {};
  const outMap: Record<string, SoundParamRecord> = {};
  for (const [designId, fields] of Object.entries(unit.designs ?? {})) {
    checkMap[designId] = {};
    outMap[designId] = { ...fields };
    for (const [f, entry] of Object.entries(fields)) {
      checkMap[designId]![f] = toDesignCheckVal(entry.value, entry.unit);
    }
  }
  for (const pending of unit.pendingDesigns ?? []) {
    checkMap[pending.designId] = { ...(checkMap[pending.designId] ?? {}), ...pending.checkFields };
    outMap[pending.designId] = { ...(outMap[pending.designId] ?? {}), ...pending.fields };
  }
  return { checkMap, outMap };
};

interface SoundCrossState {
  readonly units: ReadonlyMap<string, CrossSoundDesignUnit>;
  readonly relativePath: (owner: string, specifier: string) => string;
  readonly onImportUsed: (owner: string, alias: string) => void;
  readonly checkByUnit: ReadonlyMap<string, Record<string, Record<string, DesignCheckVal>>>;
  readonly outByUnit: ReadonlyMap<string, Record<string, SoundParamRecord>>;
  readonly active: Set<string>;
}

const makeExternalLookup =
  (ownerPath: string, state: SoundCrossState) =>
  (rawPath: string): DesignCheckVal | null => {
    const [alias, designId, field] = rawPath.split('.');
    if (!alias || !designId || !field) return null;
    const imp = state.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
    if (!imp) return null;
    state.onImportUsed(ownerPath, alias);
    return evalSoundCrossField(state.relativePath(ownerPath, imp.path), designId, field, state);
  };

const evalSoundCrossField = (
  ownerPath: string,
  designId: string,
  field: string,
  state: SoundCrossState,
): DesignCheckVal | null => {
  const existing = state.checkByUnit.get(ownerPath)?.[designId]?.[field];
  if (existing) return existing;
  const pending = state.units.get(ownerPath)?.pendingDesigns?.find((d) => d.designId === designId);
  const item = pending?.pendingFields.find((p) => p.field === field);
  if (!item) return null;
  const key = `${ownerPath}\u0000${designId}.${field}`;
  if (state.active.has(key)) return null;
  state.active.add(key);
  const val = new CheckParser(
    tokenizeCheck(item.raw),
    designId,
    state.checkByUnit.get(ownerPath)!,
    makeExternalLookup(ownerPath, state),
  ).evalAll();
  state.active.delete(key);
  if (val) {
    state.checkByUnit.get(ownerPath)![designId]![field] = val;
    if (val.kind !== 'tuple') {
      state.outByUnit.get(ownerPath)![designId]![field] = designCheckValToParam(val);
    }
  }
  return val;
};

const verifySoundCrossChecks = (
  unitPath: string,
  pending: PendingSoundDesign,
  state: SoundCrossState,
  failAt: (file: string, offset: number, msg: string) => never,
): void => {
  const external = makeExternalLookup(unitPath, state);
  const designs = state.checkByUnit.get(unitPath)!;
  for (const check of pending.checks) {
    const res = new CheckParser(
      tokenizeCheck(check.rawExpr),
      pending.designId,
      designs,
      external,
    ).evalAll();
    if (res?.kind !== 'bool' || !res.value) {
      failAt(
        unitPath,
        check.offset,
        `asset.design-check: Design check "${pending.designId}.${check.name}" failed.`,
      );
    }
  }
};

/** Resolves cross-module `alias.Design.field` references across imported sound units. */
export const resolveCrossModuleSoundDesigns = (
  units: ReadonlyMap<string, CrossSoundDesignUnit>,
  relativePath: (owner: string, specifier: string) => string,
  onImportUsed: (owner: string, alias: string) => void,
  failAt: (file: string, offset: number, msg: string) => never,
): ReadonlyMap<
  string,
  Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
      >
    >
  >
> => {
  const checkByUnit = new Map<string, Record<string, Record<string, DesignCheckVal>>>();
  const outByUnit = new Map<string, Record<string, SoundParamRecord>>();
  for (const [unitPath, unit] of units) {
    const cloned = cloneDesignsForUnit(unit);
    checkByUnit.set(unitPath, cloned.checkMap);
    outByUnit.set(unitPath, cloned.outMap);
  }
  const state: SoundCrossState = {
    units,
    relativePath,
    onImportUsed,
    checkByUnit,
    outByUnit,
    active: new Set(),
  };
  for (const [unitPath, unit] of units) {
    for (const pending of unit.pendingDesigns ?? []) {
      for (const item of pending.pendingFields)
        evalSoundCrossField(unitPath, pending.designId, item.field, state);
      verifySoundCrossChecks(unitPath, pending, state, failAt);
    }
  }
  return outByUnit;
};
