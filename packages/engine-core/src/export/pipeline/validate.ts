import {
  compareText,
  isDenseContractArray,
  hasExactContractKeys,
} from '@ashfox/internal-contracts';
import type { ExportFormatProfile } from '../../model/exportFormat';
import {
  adaptCanonicalProjectForExport,
  canonicalProjectFromExportAdapter,
  type ExportAdaptedDocument,
} from '../adapter';
import { validateProjectDocument } from '../../validation/project/validate';
import { validateFormatProfile } from '../targetCheck/validate';
import { createValidationContext } from '../../validation/context';
import type { InvariantFinding } from '../../validation/contract';
import { ProjectExportError } from '../contract';
import type { ExportPreset } from '../compatibility';
import { exportPresetForProfile } from '../compatibility/target';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import {
  sealCanonicalBoneFrame,
  isSealedCanonicalTextureRaster,
  type ProjectDocument,
} from '../../model';
import { deepFreeze, isFullyFrozen } from '../../immutable';
import { registeredExportCompatibilityEntries } from '../compatibility/registry';
import { PBR_MAP_KEYS, type TextureAsset } from '../../model/texture';
import { ownedCopy, publishReadonly, type ReadonlyUint8Array } from '../../readonlyBuffer';
import { validatePbrMapRaster } from '../../validation/document/textures';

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

const validatedTargetPreset = new WeakMap<object, ExportPreset>();

export const assertValidatedExportTargetDocument = (
  document: ExportAdaptedDocument,
  expected: ExportPreset | readonly ExportPreset[],
): void => {
  const actual = validatedTargetPreset.get(document);
  const allowed = Array.isArray(expected) ? expected : [expected];
  if (actual === undefined || !allowed.includes(actual))
    throw new TypeError('Target builder requires its exact sealed validated export document.');
};

const invalidData = (errorMessage: string, path: string, message: string): never => {
  throw new ProjectExportError(errorMessage, [
    { code: 'format.unsupported_data', severity: 'error', path, message },
  ]);
};

const boundsFields = new Set(['width', 'height', 'offset']);
const checkVisibleBounds = (profile: ExportFormatProfile, errorMessage: string) => {
  if (!('visibleBounds' in profile)) return;
  const bounds = profile.visibleBounds;
  const path = 'formatProfile.visibleBounds';
  if (!bounds || typeof bounds !== 'object' || !hasExactContractKeys(bounds, boundsFields))
    return invalidData(
      errorMessage,
      path,
      'Export profile fields do not match the current target contract.',
    );
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height))
    invalidData(errorMessage, path, 'Visible bounds width and height must be finite data numbers.');
  if (!isDenseContractArray(bounds.offset, 3) || !bounds.offset.every(Number.isFinite))
    invalidData(
      errorMessage,
      path + '.offset',
      'Visible bounds offset must be one plain dense three-number array.',
    );
};

const checkProfile = (profile: ExportFormatProfile, errorMessage: string): void => {
  const reject = (path: string, message: string) => invalidData(errorMessage, path, message);
  if (!profile || typeof profile !== 'object' || Array.isArray(profile))
    return reject('formatProfile', 'Export profile data must be one plain object.');
  const entry = registeredExportCompatibilityEntries().find(
    ({ profile: base }) => base.id === profile.id,
  );
  if (!entry)
    return reject('formatProfile.id', 'Export profile id has no current target authority.');
  const required = [...Object.keys(entry.profile).filter((key) => key !== 'parent'), 'modelPath'];
  if (entry.target !== 'glb') required.push('namespace');
  if (entry.animationSupport === 'actor') required.push('animationPath', 'geometryIdentifier');
  const optional =
    entry.animationSupport === 'actor'
      ? ['visibleBounds']
      : entry.target === 'glb'
        ? ['copyright']
        : ['parent', 'ambientOcclusion', 'guiLight'];
  if (
    required.some((key) => !Object.hasOwn(profile, key)) ||
    Object.keys(profile).some((key) => !required.includes(key) && !optional.includes(key))
  )
    reject('formatProfile', 'Export profile fields do not match the current target contract.');
  if (typeof profile.modelPath !== 'string')
    reject('formatProfile.modelPath', 'Expected a model path.');
  checkVisibleBounds(profile, errorMessage);
};

// Check every map before allocating pixels. Aliased channels share one owned copy per export.
const validatePixelMaps = (
  textures: ProjectDocument['textures'],
  path: string,
  errorMessage: string,
) => {
  for (const [id, texture] of Object.entries(textures)) {
    const pbr = texture?.pbr;
    if (pbr === undefined) continue;
    if (!pbr || typeof pbr !== 'object')
      invalidData(errorMessage, `${path}.textures.${id}.pbr`, 'Expected a PBR material.');
    for (const key of PBR_MAP_KEYS) {
      if (!Object.hasOwn(pbr, key)) continue;
      validatePbrMapRaster(pbr[key], `${path}.textures.${id}.pbr.${key}`, {
        valid: true,
        add(finding) {
          throw new ProjectExportError(errorMessage, [finding]);
        },
      });
    }
  }
};

const ownTextures = (textures: ProjectDocument['textures']) => {
  const pixels = new Map<ReadonlyUint8Array, ReadonlyUint8Array>();
  const own = ({ raster, pbr, ...fields }: TextureAsset) => {
    const copy: TextureAsset = structuredClone(fields);
    if (raster !== undefined)
      copy.raster = isSealedCanonicalTextureRaster(raster) ? raster : structuredClone(raster);
    if (!pbr) return copy;
    const material = { ...pbr };
    for (const key of PBR_MAP_KEYS) {
      const map = pbr[key];
      if (!map) continue;
      const rgba = pixels.get(map.rgba) ?? publishReadonly(ownedCopy(map.rgba));
      pixels.set(map.rgba, rgba);
      material[key] = { ...map, rgba };
    }
    return { ...copy, pbr: material };
  };
  return Object.fromEntries(Object.entries(textures).map(([id, texture]) => [id, own(texture)]));
};

// Share engine-frozen data while isolating mutable inputs before asynchronous blob resolution.
const ownDocument = <T extends ProjectDocument>(
  input: T,
  path: string,
  errorMessage: string,
): T => {
  const { textures, scene, animations, ...rest } = input;
  if (!textures) invalidData(errorMessage, path + '.textures', 'Missing texture records.');
  validatePixelMaps(textures, path, errorMessage);
  const ownedScene = isFullyFrozen(scene) ? scene : structuredClone(scene);
  if (ownedScene !== scene) {
    for (const node of Object.values(ownedScene.nodes)) {
      if (node.kind === 'bone') sealCanonicalBoneFrame(node);
    }
  }
  return deepFreeze({
    ...structuredClone(rest),
    scene: ownedScene,
    animations: isFullyFrozen(animations) ? animations : structuredClone(animations),
    textures: ownTextures(textures),
  } as T);
};

export const validateExportTarget = <TProfileId extends ExportFormatProfile['id']>(
  input: ExportAdaptedDocument,
  target: ExportTargetValidation<TProfileId>,
): ValidatedExportTarget<TProfileId> => {
  checkProfile(input.formatProfile, target.errorMessage);
  if (!isDenseContractArray(input.scene?.roots))
    invalidData(
      target.errorMessage,
      'document.scene.roots',
      'Export arrays must be dense and contain no extra fields.',
    );
  const document = ownDocument(input, 'document', target.errorMessage);
  return validateOwnedTarget(document, canonicalProjectFromExportAdapter(document), target);
};

const validateOwnedTarget = <TProfileId extends ExportFormatProfile['id']>(
  document: ExportAdaptedDocument,
  canonical: ProjectDocument,
  target: ExportTargetValidation<TProfileId>,
): ValidatedExportTarget<TProfileId> => {
  const canonicalReport = validateProjectDocument(canonical);
  const adapterContext = createValidationContext();
  const animationCapabilities = validateFormatProfile(document, adapterContext.add);
  const findings = [...canonicalReport.findings, ...adapterContext.findings].sort(
    (left, right) => compareText(left.path, right.path) || compareText(left.code, right.code),
  );
  if (
    findings.some((f) => f.severity === 'error') ||
    document.formatProfile.id !== target.profileId
  )
    throw new ProjectExportError(target.errorMessage, findings);
  validatedTargetPreset.set(document, exportPresetForProfile(document.formatProfile));
  return {
    document,
    profile: document.formatProfile as Extract<ExportFormatProfile, { id: TProfileId }>,
    findings,
    animationCapabilities: deepFreeze(animationCapabilities),
  };
};

export const gltfValidationTarget = Object.freeze({
  profileId: 'gltf.2',
  errorMessage: 'glTF 2.0 export validation failed.',
} as const);

export const validateStructureGltfTarget = (input: ProjectDocument, modelPath: string) => {
  const canonical = ownDocument(input, 'structure.document', 'Structure document snapshot failed.');
  const adapted = adaptCanonicalProjectForExport(canonical, { target: 'glb', modelPath });
  const validation = validateOwnedTarget(deepFreeze(adapted), canonical, gltfValidationTarget);
  return { canonical, validation };
};
