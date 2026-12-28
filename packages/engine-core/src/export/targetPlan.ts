import {
  EXPORT_TARGET_DEFINITIONS,
  type ExportFormatProfile,
  type ExportPreset,
  type ExportTargetDefinition,
} from '../model/exportFormat';
import type { ExportAdapterInput } from '../project/exportInput';
import type { ExportBundle, ExportTargetId } from './contract';

export type { ExportPreset };

type TargetEntryFor<TTarget extends ExportPreset> = Extract<
  ExportTargetDefinition,
  { target: TTarget }
>;

const findTarget = <TTarget extends ExportPreset>(
  preset: TTarget,
): TargetEntryFor<TTarget> | undefined =>
  EXPORT_TARGET_DEFINITIONS.find((entry) => entry.target === preset) as
    TargetEntryFor<TTarget> | undefined;

const findTargetById = (id: ExportTargetId): ExportTargetDefinition | undefined =>
  EXPORT_TARGET_DEFINITIONS.find((entry) => entry.profile.id === id);

const targetVersion = (entry: ExportTargetDefinition): string =>
  entry.profile.id === 'gltf.2' ? entry.profile.version : entry.profile.minecraftVersion;

class ExportTargetContractError extends TypeError {
  readonly code = 'export.target_contract_invalid' as const;

  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'ExportTargetContractError';
  }
}

export const exportCompatibilityFor = (target: ExportPreset): ExportTargetDefinition | null =>
  findTarget(target) ?? null;

export const requiredJavaResourcePackFormat = (
  target: ExportPreset,
): readonly [number, number] | null => {
  const profile = findTarget(target)?.profile;
  return profile && 'resourcePackFormat' in profile ? [profile.resourcePackFormat, 0] : null;
};

export const exportProfileForAdapter = (input: ExportAdapterInput): ExportFormatProfile => {
  const { target, modelPath } = input;
  if (target === 'glb') return { ...findTarget(target)!.profile, modelPath };
  if (target === 'java_block') {
    const { target: preset, ...fields } = input;
    return { ...findTarget(preset)!.profile, ...fields };
  }
  return {
    ...findTarget(target)!.profile,
    namespace: input.namespace,
    modelPath,
    animationPath: modelPath,
    geometryIdentifier: `geometry.${modelPath.split('/').join('.')}`,
  };
};

export const exportTargetDescriptorForPreset = <TTarget extends ExportPreset>(preset: TTarget) => {
  const entry = findTarget(preset);
  if (!entry) {
    throw new ExportTargetContractError(
      'exportAdapter.target',
      `Unknown export target "${String(preset)}".`,
    );
  }
  return {
    preset: entry.target,
    target: Object.freeze({ id: entry.profile.id, version: targetVersion(entry) }),
    artifact: entry.artifact,
  } as Readonly<{
    readonly preset: TTarget;
    readonly target: Readonly<{
      readonly id: TargetEntryFor<TTarget>['profile']['id'];
      readonly version: string;
    }>;
    readonly artifact: TargetEntryFor<TTarget>['artifact'];
  }>;
};

const INVALID_PRESET_MSG = 'Export files do not identify one current delivery preset.';

export const assertExportBundleMatchesPreset = (
  requested: ExportPreset,
  bundle: ExportBundle,
): void => {
  const entry = findTargetById(bundle.target.id);
  const bad = (path: string, message = INVALID_PRESET_MSG): never => {
    throw new ExportTargetContractError(path, message);
  };
  if (!entry) bad('exportBundle.target.id');
  const { artifact } = entry!;
  if (bundle.rootPath !== artifact.rootPath) bad('exportBundle.rootPath');
  const primary = bundle.files
    .map((file, index) => ({ file, index }))
    .filter(({ file }) => file.role === artifact.primaryRole);
  if (primary.length !== 1) bad('exportBundle.files');
  const { file, index } = primary[0]!;
  if (
    file.kind !== artifact.primaryKind ||
    file.contentType !== artifact.primaryContentType ||
    !file.path.endsWith(artifact.primarySuffix)
  ) {
    bad(`exportBundle.files[${index}]`);
  }
  if (bundle.target.version !== targetVersion(entry!))
    bad('exportBundle.target.version', 'Emitted target version is not current.');
  if (entry!.target !== requested)
    bad('exportBundle.files', `Requested ${requested} but emitted ${entry!.target}.`);
};
