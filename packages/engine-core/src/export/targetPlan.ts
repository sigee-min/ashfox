import {
  EXPORT_TARGET_DEFINITIONS,
  type ExportFormatProfile,
  type ExportPreset,
  type ExportTargetDefinition,
} from '../model/exportFormat';
import { javaBlockModelOptions, type ExportAdapterInput } from '../project/exportInput';
import type { ExportBundle, ExportTargetId } from './contract';

export type { ExportPreset };

const findTarget = (preset: ExportPreset): ExportTargetDefinition | undefined =>
  EXPORT_TARGET_DEFINITIONS.find((entry) => entry.target === preset);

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

export const exportProfileForAdapter = (input: ExportAdapterInput): ExportFormatProfile | null => {
  const compat = findTarget(input.target);
  if (!compat) return null;
  if (input.target === 'glb' && compat.profile.id === 'gltf.2') {
    return { ...compat.profile, modelPath: input.modelPath };
  }
  if (input.target === 'java_block' && compat.profile.id === 'minecraft.java_block') {
    return {
      ...compat.profile,
      namespace: input.namespace,
      modelPath: input.modelPath,
      ...javaBlockModelOptions(input),
    };
  }
  if (
    (input.target === 'bedrock' && compat.profile.id === 'minecraft.bedrock') ||
    (input.target === 'geckolib5' && compat.profile.id === 'minecraft.java.geckolib5')
  ) {
    return {
      ...compat.profile,
      namespace: input.namespace,
      modelPath: input.modelPath,
      animationPath: input.modelPath,
      geometryIdentifier: `geometry.${input.modelPath.split('/').join('.')}`,
    };
  }
  return null;
};

type TargetEntryFor<TTarget extends ExportPreset> = Extract<
  ExportTargetDefinition,
  { target: TTarget }
>;

export const exportTargetDescriptorForPreset = <TTarget extends ExportPreset>(
  preset: TTarget,
): Readonly<{
  readonly preset: TTarget;
  readonly target: Readonly<{
    readonly id: TargetEntryFor<TTarget>['profile']['id'];
    readonly version: string;
  }>;
  readonly artifact: TargetEntryFor<TTarget>['artifact'];
}> => {
  const entry = findTarget(preset) as TargetEntryFor<TTarget> | undefined;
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

export const exportPresetForProfile = (profile: ExportFormatProfile): ExportPreset => {
  const entry =
    typeof profile === 'object' && profile !== null ? findTargetById(profile.id) : undefined;
  if (!entry) {
    throw new ExportTargetContractError(
      'formatProfile.id',
      `Unknown export target id "${String((profile as { id?: unknown } | null)?.id)}".`,
    );
  }
  return entry.target;
};

export const assertExportBundleMatchesPreset = (
  requested: ExportPreset,
  bundle: ExportBundle,
): void => {
  const entry = findTargetById(bundle.target.id);
  const bad = (path: string, message: string): never => {
    throw new ExportTargetContractError(path, message);
  };
  if (!entry)
    bad('exportBundle.target.id', 'Export files do not identify one current delivery preset.');
  const { artifact } = entry!;
  if (bundle.rootPath !== artifact.rootPath) {
    bad('exportBundle.rootPath', 'Export files do not identify one current delivery preset.');
  }
  const primary = bundle.files
    .map((file, index) => ({ file, index }))
    .filter(({ file }) => file.role === artifact.primaryRole);
  if (primary.length !== 1) {
    bad('exportBundle.files', 'Export files do not identify one current delivery preset.');
  }
  const { file, index } = primary[0]!;
  if (
    file.kind !== artifact.primaryKind ||
    file.contentType !== artifact.primaryContentType ||
    !file.path.endsWith(artifact.primarySuffix)
  ) {
    bad(
      `exportBundle.files[${index}]`,
      'Export files do not identify one current delivery preset.',
    );
  }
  if (bundle.target.version !== targetVersion(entry!)) {
    bad('exportBundle.target.version', 'Emitted target version is not current.');
  }
  if (entry!.target !== requested) {
    bad('exportBundle.files', `Requested ${requested} but emitted ${entry!.target}.`);
  }
};
