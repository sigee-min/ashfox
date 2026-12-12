import { compareText } from '@ashfox/internal-contracts';
import type { ExportFormatProfile } from '../../model/exportFormat';
import {
  adaptCanonicalProjectForExport,
  adaptProjectForExport,
  canonicalProjectFromExportAdapter,
  type ExportAdaptedDocument,
} from '../adapter';
import type { ExportAdapterInput } from '../../project/exportInput';
import { validateProjectDocument } from '../../validation/project/validate';
import { validateFormatProfile } from '../targetCheck/validate';
import { createValidationContext } from '../../validation/context';
import type { InvariantFinding, ValidationReport } from '../../validation/contract';
import type { AssetProject } from '../../project/asset';
import { ProjectExportError } from '../contract';
import type { ExportPreset } from '../compatibility';
import { exportPresetForProfile } from '../compatibility/target';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { ProjectDocument } from '../../model';
import { snapshotSealedDocument, snapshotExportData } from './dataSnapshot';
import { snapshotExportTargetDocument } from './profileSnapshot';
import { snapshotAssetProject } from './projectSnapshot';

interface ExportTargetValidation<TProfileId extends ExportFormatProfile['id']> {
  profileId: TProfileId;
  errorMessage: string;
}

interface ValidatedExportTarget<TProfileId extends ExportFormatProfile['id']> {
  document: ExportAdaptedDocument;
  profile: Extract<ExportFormatProfile, { id: TProfileId }>;
  findings: readonly InvariantFinding[];
  animationCapabilities: ProjectAnimationCapabilityReport;
}

interface AdaptedExportValidationResult extends ValidationReport {
  animationCapabilities: ProjectAnimationCapabilityReport;
}

const validateAdaptedExportTarget = (
  snapshot: ExportAdaptedDocument,
  canonical: ProjectDocument,
): AdaptedExportValidationResult => {
  const canonicalReport = validateProjectDocument(canonical);
  const adapterContext = createValidationContext();
  const animationCapabilities = validateFormatProfile(snapshot, adapterContext.add);
  const findings = [...canonicalReport.findings, ...adapterContext.findings].sort(
    (left, right) => compareText(left.path, right.path) || compareText(left.code, right.code),
  );
  return {
    valid: !findings.some((finding) => finding.severity === 'error'),
    findings,
    animationCapabilities,
  };
};

/** Preflight one immutable asset project for a delivery target. */
export function validateAssetProjectExportTarget(
  project: AssetProject,
  adapter: ExportAdapterInput,
): ValidationReport {
  if (arguments.length !== 2)
    throw new TypeError(
      'validateAssetProjectExportTarget expects an AssetProject and adapter input.',
    );
  const snapshot = snapshotAssetProject(project);
  const adapted = adaptProjectForExport(snapshot.document, adapter);
  const target = snapshotExportTargetDocument(
    adapted,
    'Export target preflight could not snapshot the target contract.',
  );
  const report = validateAdaptedExportTarget(target, canonicalProjectFromExportAdapter(target));
  return {
    valid: report.valid,
    findings: report.findings,
  };
}

const validatedTargetPreset = new WeakMap<object, ExportPreset>();

const validationTargetData = <TProfileId extends ExportFormatProfile['id']>(
  value: ExportTargetValidation<TProfileId>,
): ExportTargetValidation<TProfileId> => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw new TypeError('Export validation target must be one exact plain data object.');
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== 2 ||
    keys.some((key) => typeof key !== 'string') ||
    !keys.includes('profileId') ||
    !keys.includes('errorMessage')
  ) {
    throw new TypeError('Export validation target must contain exactly two current fields.');
  }
  const profileId = Object.getOwnPropertyDescriptor(value, 'profileId');
  const errorMessage = Object.getOwnPropertyDescriptor(value, 'errorMessage');
  if (
    profileId === undefined ||
    !profileId.enumerable ||
    !('value' in profileId) ||
    errorMessage === undefined ||
    !errorMessage.enumerable ||
    !('value' in errorMessage) ||
    typeof errorMessage.value !== 'string'
  )
    throw new TypeError('Export validation target must contain own enumerable data fields.');
  return Object.freeze({
    profileId: profileId.value as TProfileId,
    errorMessage: errorMessage.value,
  });
};

export const assertValidatedExportTargetDocument = (
  document: ExportAdaptedDocument,
  expected: ExportPreset | readonly ExportPreset[],
): void => {
  const actual = validatedTargetPreset.get(document);
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (actual === undefined || !allowed.includes(actual))
    throw new TypeError('Target builder requires its exact sealed validated export document.');
};

export const validateExportTarget = <TProfileId extends ExportFormatProfile['id']>(
  document: ExportAdaptedDocument,
  target: ExportTargetValidation<TProfileId>,
): ValidatedExportTarget<TProfileId> => {
  const requested = validationTargetData(target);
  const snapshot = snapshotExportTargetDocument(document, requested.errorMessage);
  return validateOwnedTarget(snapshot, canonicalProjectFromExportAdapter(snapshot), requested);
};

const validateOwnedTarget = <TProfileId extends ExportFormatProfile['id']>(
  snapshot: ExportAdaptedDocument,
  canonical: ProjectDocument,
  requested: ExportTargetValidation<TProfileId>,
): ValidatedExportTarget<TProfileId> => {
  const report = validateAdaptedExportTarget(snapshot, canonical);
  const findings = report.findings;
  const valid = report.valid;
  const preset = exportPresetForProfile(snapshot.formatProfile);
  if (!valid || snapshot.formatProfile.id !== requested.profileId) {
    throw new ProjectExportError(requested.errorMessage, findings);
  }
  const animationCapabilities = snapshotExportData(
    report.animationCapabilities,
    'export.animationCapabilities',
    requested.errorMessage,
  );
  validatedTargetPreset.set(snapshot, preset);
  return {
    document: snapshot,
    profile: snapshot.formatProfile as Extract<ExportFormatProfile, { id: TProfileId }>,
    findings,
    animationCapabilities,
  };
};

export const gltfValidationTarget = Object.freeze({
  profileId: 'gltf.2',
  errorMessage: 'glTF 2.0 export validation failed.',
} as const);

/** The GLB view adds only an engine-created profile to the detached canonical graph. */
export const validateStructureGltfTarget = (input: ProjectDocument, modelPath: string) => {
  const canonical = snapshotSealedDocument(
    input,
    'structure.document',
    'Structure document snapshot failed.',
  );
  const adapted = adaptCanonicalProjectForExport(canonical, { target: 'glb', modelPath });
  Object.freeze(adapted.formatProfile);
  const validation = validateOwnedTarget(Object.freeze(adapted), canonical, gltfValidationTarget);
  return { canonical, validation };
};
