import type { ExportBundle, ExportTargetId } from '../contract';
import type { ExportFormatProfile } from '../../model/exportFormat';
import {
  registeredExportCompatibilityEntries,
  type ExportCompatibilityEntry,
  type ExportPreset,
} from './registry';

type ExportTargetEntryFor<TTarget extends ExportPreset> = Extract<
  ExportCompatibilityEntry,
  { target: TTarget }
>;

type ExportTargetDescriptorFor<TTarget extends ExportPreset> = Readonly<{
  readonly preset: TTarget;
  readonly target: Readonly<{
    readonly id: ExportTargetEntryFor<TTarget>['profile']['id'];
    readonly version: string;
  }>;
  readonly namespaceRequired: boolean;
  readonly artifact: ExportTargetEntryFor<TTarget>['artifact'];
}>;

type CurrentExportTargetDescriptor = {
  [TTarget in ExportPreset]: ExportTargetDescriptorFor<TTarget>;
}[ExportPreset];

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

const targetVersionForEntry = (entry: ExportCompatibilityEntry): string => {
  switch (entry.profile.id) {
    case 'gltf.2':
      return entry.profile.version;
    case 'minecraft.bedrock':
    case 'minecraft.java.geckolib5':
    case 'minecraft.java_block':
      return entry.profile.minecraftVersion;
    default: {
      const exhaustive: never = entry.profile;
      return exhaustive;
    }
  }
};

const descriptorForEntry = (entry: ExportCompatibilityEntry): CurrentExportTargetDescriptor =>
  Object.freeze({
    preset: entry.target,
    target: Object.freeze({
      id: entry.profile.id,
      version: targetVersionForEntry(entry),
    }),
    namespaceRequired: entry.profile.id !== 'gltf.2',
    artifact: entry.artifact,
  }) as CurrentExportTargetDescriptor;

const entriesByTargetId: ReadonlyMap<ExportTargetId, ExportCompatibilityEntry> = new Map(
  registeredExportCompatibilityEntries().map((entry) => [entry.profile.id, entry]),
);

const targetDescriptors = Object.freeze(
  Object.fromEntries(
    registeredExportCompatibilityEntries().map((entry) => [
      entry.target,
      descriptorForEntry(entry),
    ]),
  ),
) as Readonly<{ [TTarget in ExportPreset]: ExportTargetDescriptorFor<TTarget> }>;

export function exportTargetDescriptorForPreset<TTarget extends ExportPreset>(
  preset: TTarget,
): ExportTargetDescriptorFor<TTarget> {
  if (arguments.length !== 1)
    throw new TypeError('exportTargetDescriptorForPreset expects exactly one preset.');
  if (!Object.prototype.hasOwnProperty.call(targetDescriptors, preset)) {
    throw new ExportTargetContractError(
      'exportAdapter.target',
      `Unknown export target "${String(preset)}".`,
    );
  }
  return targetDescriptors[preset];
}

type ExportPresetForProfile<TProfile extends ExportFormatProfile> = Extract<
  ExportCompatibilityEntry,
  { profile: { id: TProfile['id'] } }
>['target'];

export function exportPresetForProfile<TProfile extends ExportFormatProfile>(
  profile: TProfile,
): ExportPresetForProfile<TProfile> {
  if (arguments.length !== 1)
    throw new TypeError('exportPresetForProfile expects exactly one profile.');
  const entry =
    typeof profile === 'object' && profile !== null ? entriesByTargetId.get(profile.id) : undefined;
  if (!entry) {
    throw new ExportTargetContractError(
      'formatProfile.id',
      `Unknown export target id "${String((profile as { id?: unknown } | null)?.id)}".`,
    );
  }
  return entry.target as ExportPresetForProfile<TProfile>;
}

type BundlePresetResult = Readonly<{
  preset: ExportPreset | null;
  path: string;
}>;

const bundlePreset = (bundle: ExportBundle): BundlePresetResult => {
  const entry = entriesByTargetId.get(bundle.target.id);
  if (!entry) return { preset: null, path: 'exportBundle.target.id' };
  const { artifact } = entry;
  if (bundle.rootPath !== artifact.rootPath) {
    return { preset: null, path: 'exportBundle.rootPath' };
  }
  const primary = bundle.files
    .map((file, index) => ({ file, index }))
    .filter(({ file }) => file.role === artifact.primaryRole);
  if (primary.length !== 1) {
    return { preset: null, path: 'exportBundle.files' };
  }
  const { file, index } = primary[0]!;
  return file.kind === artifact.primaryKind &&
    file.contentType === artifact.primaryContentType &&
    file.path.endsWith(artifact.primarySuffix)
    ? { preset: entry.target, path: '' }
    : { preset: null, path: `exportBundle.files[${index}]` };
};

export function exportPresetForBundle(bundle: ExportBundle): ExportPreset | null {
  if (arguments.length !== 1)
    throw new TypeError('exportPresetForBundle expects exactly one bundle.');
  const result = bundlePreset(bundle);
  if (result.preset === null) return null;
  const descriptor = exportTargetDescriptorForPreset(result.preset);
  return bundle.target.id === descriptor.target.id &&
    bundle.target.version === descriptor.target.version
    ? result.preset
    : null;
}

export function assertExportBundleMatchesPreset(
  requested: ExportPreset,
  bundle: ExportBundle,
): void {
  if (arguments.length !== 2)
    throw new TypeError('assertExportBundleMatchesPreset expects a preset and bundle.');
  const result = bundlePreset(bundle);
  if (result.preset === null)
    throw new ExportTargetContractError(
      result.path,
      'Export files do not identify one current delivery preset.',
    );
  const descriptor = exportTargetDescriptorForPreset(result.preset);
  if (bundle.target.id !== descriptor.target.id)
    throw new ExportTargetContractError(
      'exportBundle.target.id',
      'Emitted target ID does not match its preset.',
    );
  if (bundle.target.version !== descriptor.target.version) {
    throw new ExportTargetContractError(
      'exportBundle.target.version',
      'Emitted target version is not current.',
    );
  }
  if (result.preset !== requested)
    throw new ExportTargetContractError(
      result.path || 'exportBundle.files',
      `Requested ${requested} but emitted ${result.preset}.`,
    );
}
