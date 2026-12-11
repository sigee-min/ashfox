import {
  CAMERA_PRESET_IDS,
  CAMERA_VIEW_KINDS,
  cameraFieldError,
  readResolvedCamera,
  type CameraOverrides,
  type CameraPresetId,
  type CameraViewKind,
  type ResolvedCamera,
} from '../../../../../library/sdk/spec/camera';
import { failDecl } from '../../project/directory/declTokens';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { ashfoxScalarExprValue } from '../../project/program/syntax/blockLowering';
import { parseAshfoxTokens } from '../../project/program/syntax/blockParser';
import { extractExportedDesignData } from '../../project/program/syntax/designExtract';
import { lexProgramSource } from '../../project/program/syntax/lex';
import { CAMERA_STD_MODULE, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { deepFreeze } from '../../immutable';

const designName = (id: string): string =>
  id
    .split('_')
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join('');

type Design = ReadonlyMap<string, AshfoxExpr>;
const scalar = (expr: AshfoxExpr, file: string): unknown => {
  const decoded = ashfoxScalarExprValue(expr);
  if (!decoded.ok) failDecl(file, 'Camera design expects a scalar', expr.span);
  return decoded.value;
};

const readDesign = (fields: Design, file: string) => {
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, expr] of fields) {
    const value = scalar(expr, file);
    const error = cameraFieldError(key, value);
    if (key === 'preset' || error)
      failDecl(file, error ?? 'Preset design cannot set preset', expr.span);
    out[key] = value;
  }
  return out;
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

const readRules = (fields: Design, file: string): ReadonlyMap<CameraViewKind, CameraPresetId> => {
  const rules = new Map<CameraViewKind, CameraPresetId>();
  for (const [key, expr] of fields) {
    const kind = CAMERA_VIEW_KINDS.find((k) => k === key);
    const id = scalar(expr, file);
    const preset = CAMERA_PRESET_IDS.find((p) => p === id);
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

export const createCameraResolver = (source: string | undefined): CameraResolver => {
  const file = virtualLibraryLogicalPath(CAMERA_STD_MODULE);
  if (source === undefined) failDecl(file, 'Missing implicit camera module');
  const parsed = parseAshfoxTokens(lexProgramSource(source).tokens, source, file);
  const top = parsed.file?.top;
  if (!top || top.kind !== 'module' || parsed.diagnostics.length > 0)
    failDecl(
      file,
      parsed.diagnostics[0]?.message ?? 'Expected camera module',
      parsed.diagnostics[0]?.span,
    );
  const { designs } = extractExportedDesignData(top.block.statements);
  const presets = new Map<CameraPresetId, Readonly<Record<string, unknown>>>();
  for (const preset of CAMERA_PRESET_IDS) {
    const fields = designs.get(designName(preset));
    if (!fields) failDecl(file, 'Missing camera preset ' + preset);
    const values = readDesign(fields, file);
    resolveRecord('world_spawn', preset, values, 0, file);
    presets.set(preset, values);
  }
  const rules = designs.get('ViewKinds');
  if (!rules) failDecl(file, 'Missing camera ViewKinds design');
  const defaults = readRules(rules, file);
  return {
    resolve: (kind, lookEv, overrides = {}, owner = file) => {
      const { preset = defaults.get(kind)!, ...fields } = overrides;
      return resolveRecord(kind, preset, { ...presets.get(preset), ...fields }, lookEv, owner);
    },
  };
};
