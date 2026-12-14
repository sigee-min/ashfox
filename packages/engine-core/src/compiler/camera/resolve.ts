import {
  CAMERA_VIEW_KINDS,
  readResolvedCamera,
  type CameraOverrides,
  type CameraPresetId,
  type CameraViewKind,
  type ResolvedCamera,
} from '../../../../../packages/library/sdk/spec/camera';
import { failDecl } from '../../project/directory/declTokens';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../../project/program/syntax/blockLowering';
import {
  readRecordModule,
  singleModuleRecords,
  type RecordRegistry,
} from '../../project/stdlib/records';
import { deepFreeze } from '../../immutable';
import { presetLabel } from '../presetDesignName';

type Design = ReadonlyMap<string, AshfoxExpr>;
const scalar = (expr: AshfoxExpr, file: string): unknown => {
  const decoded = ashfoxScalarExprValue(expr);
  if (!decoded.ok) failDecl(file, 'Camera design expects a scalar', expr.span);
  return decoded.value;
};

const resolveRecord = (
  viewKind: CameraViewKind,
  preset: CameraPresetId,
  fields: Readonly<Record<string, unknown>>,
  lookEv: number,
  file: string,
): ResolvedCamera => {
  const {
    exposure_mode,
    ev_compensation,
    min_ev,
    max_ev,
    brighten_ev_per_sec,
    darken_ev_per_sec,
    metering,
    max_coc_px,
    ...lens
  } = fields;
  try {
    return deepFreeze(
      readResolvedCamera({
        ...lens,
        maxCocPx: max_coc_px,
        preset,
        viewKind,
        exposure: {
          mode: exposure_mode,
          exposureEv: lookEv,
          evCompensation: ev_compensation,
          targetEv: lookEv + Number(ev_compensation),
          minEv: min_ev,
          maxEv: max_ev,
          brightenEvPerSec: brighten_ev_per_sec,
          darkenEvPerSec: darken_ev_per_sec,
          metering,
        },
      }),
    );
  } catch (err) {
    return failDecl(file, err instanceof Error ? err.message : String(err));
  }
};

const readRules = (
  fields: Design,
  file: string,
  presets: ReadonlySet<string>,
): ReadonlyMap<CameraViewKind, CameraPresetId> => {
  const rules = new Map<CameraViewKind, CameraPresetId>();
  for (const [key, expr] of fields) {
    const kind = CAMERA_VIEW_KINDS.find((k) => k === key);
    const id = scalar(expr, file);
    const preset = typeof id === 'string' && presets.has(id) ? id : undefined;
    if (!kind || !preset) failDecl(file, 'Invalid camera view-kind rule ' + key, expr.span);
    rules.set(kind, preset);
  }
  for (const kind of CAMERA_VIEW_KINDS)
    if (!rules.has(kind)) failDecl(file, 'Missing camera rule ' + kind);
  return rules;
};

export interface CameraResolver {
  readonly resolve: (
    kind: CameraViewKind,
    lookEv: number,
    overrides?: CameraOverrides,
    file?: string,
  ) => ResolvedCamera;
}

export const createCameraResolver = (
  source: string | undefined,
  file: string,
  workspace?: RecordRegistry,
): CameraResolver => {
  if (source === undefined) failDecl(file, 'Missing implicit camera module');
  const unit = readRecordModule(file, source);
  const records = workspace ?? singleModuleRecords(file, unit);
  const presets = new Map<string, string>();
  for (const { id, value } of records.all('camera_preset')) {
    const label = presetLabel(id);
    resolveRecord('world_spawn', label, value, 0, file);
    presets.set(label, id);
  }
  const [rules] = unit.designs.values();
  if (!rules || unit.designs.size !== 1) failDecl(file, 'Expected one camera view-kind design');
  const defaults = readRules(rules, file, new Set(presets.keys()));
  return {
    resolve: (kind, lookEv, overrides = {}, owner = file) => {
      const { preset = defaults.get(kind)!, ...fields } = overrides;
      const entry = records.get('camera_preset', {
        id: presets.get(preset) ?? preset,
        file: owner,
      });
      return resolveRecord(kind, preset, { ...entry.value, ...fields }, lookEv, owner);
    },
  };
};
