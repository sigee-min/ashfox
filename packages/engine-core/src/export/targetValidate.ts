import { compareText, isDenseContractArray } from '@ashfox/internal-contracts';
import type { ProjectAnimationCapabilityReport } from '../animation/capability/types';
import { deepFreeze, isFullyFrozen } from '../immutable';
import {
  isSealedCanonicalTextureRaster,
  sealCanonicalBoneFrame,
  type ProjectDocument,
} from '../model';
import type { ExportFormatProfile } from '../model/exportFormat';
import { PBR_MAP_KEYS, type TextureAsset } from '../model/texture';
import { readExportAdapterInput, type ExportAdapterInput } from '../project/exportInput';
import { ownedCopy, publishReadonly, type ReadonlyUint8Array } from '../readonlyBuffer';
import { effectivelyVisibleSceneNodeIds } from '../sceneVisibility';
import { createValidationContext } from '../validation/context';
import type { InvariantFinding } from '../validation/contract';
import { validatePbrMapRaster } from '../validation/document/textures';
import { validateProjectDocument } from '../validation/project/validate';
import {
  adapterTextures,
  javaBlockScene,
  JAVA_BLOCK_SCENE_TRANSLATION,
  type ExportAdaptedDocument,
} from './adapter';
import { bakeMirroredBoneFrames } from './adapter/mirrorBake';
import { ProjectExportError } from './contract';
import { validateMinecraftActorProfile } from './targetCheck/actor';
import { validateAnimationExportCapabilities } from './targetCheck/animation';
import { validateJavaBlockProfile } from './targetCheck/block';
import { validateGltfProfile } from './targetCheck/gltf';
import { exportProfileForAdapter, type ExportPreset } from './targetPlan';

export interface ValidatedExportTarget<TProfileId extends ExportFormatProfile['id']> {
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
  if (actual === undefined || !allowed.includes(actual)) {
    throw new TypeError('Target builder requires its exact sealed validated export document.');
  }
};

const invalidData = (errorMessage: string, path: string, message: string): never => {
  throw new ProjectExportError(errorMessage, [
    { code: 'format.unsupported_data', severity: 'error', path, message },
  ]);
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
    if (!pbr || typeof pbr !== 'object') {
      invalidData(errorMessage, `${path}.textures.${id}.pbr`, 'Expected a PBR material.');
    }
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
    if (raster !== undefined) {
      copy.raster = isSealedCanonicalTextureRaster(raster) ? raster : structuredClone(raster);
    }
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
const ownDocument = (
  input: ProjectDocument,
  path: string,
  errorMessage: string,
): ProjectDocument => {
  const { textures, scene, animations, ...rest } = input;
  if (!textures) invalidData(errorMessage, path + '.textures', 'Missing texture records.');
  if (
    'formatProfile' in input ||
    'deliveryAdaptation' in input ||
    Object.values(textures).some((texture) => 'minecraft' in texture)
  )
    throw new TypeError('Export requires a canonical project without delivery fields.');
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
  });
};

export const validateExportTarget = <TProfileId extends ExportFormatProfile['id']>(
  input: ProjectDocument,
  adapter: ExportAdapterInput,
  target: {
    profileId: TProfileId;
    errorMessage: string;
    snapshot?: { path: string; errorMessage: string };
  },
) => {
  const { path, errorMessage } = target.snapshot ?? {
    path: 'document',
    errorMessage: target.errorMessage,
  };
  if (!isDenseContractArray(input.scene?.roots)) {
    invalidData(
      errorMessage,
      path + '.scene.roots',
      'Export arrays must be dense and contain no extra fields.',
    );
  }
  const canonical = ownDocument(input, path, errorMessage);
  const preset = readExportAdapterInput(adapter);
  const profile = exportProfileForAdapter(preset);
  const actor = profile.id === 'minecraft.bedrock' || profile.id === 'minecraft.java.geckolib5';
  const mirror = actor ? bakeMirroredBoneFrames(canonical) : null;
  const source = mirror?.document ?? canonical;
  const document = deepFreeze<ExportAdaptedDocument>({
    ...source,
    formatProfile: profile,
    textures: adapterTextures(source, profile),
    ...(profile.id === 'minecraft.java_block'
      ? {
          scene: javaBlockScene(source.scene),
          deliveryAdaptation: { sceneTranslation: JAVA_BLOCK_SCENE_TRANSLATION },
        }
      : mirror?.bakedBoneIds.length
        ? { deliveryAdaptation: { mirroredBoneIds: mirror.bakedBoneIds } }
        : {}),
  });
  const canonicalReport = validateProjectDocument(canonical);
  const adapterContext = createValidationContext();
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  validateJavaBlockProfile(document, visibleNodeIds, adapterContext.add);
  validateMinecraftActorProfile(document, visibleNodeIds, adapterContext.add);
  validateGltfProfile(document, visibleNodeIds, adapterContext.add);
  const animationCapabilities = validateAnimationExportCapabilities(
    document,
    visibleNodeIds,
    adapterContext.add,
  );
  const findings = [...canonicalReport.findings, ...adapterContext.findings].sort(
    (left, right) => compareText(left.path, right.path) || compareText(left.code, right.code),
  );
  if (
    findings.some((f) => f.severity === 'error') ||
    document.formatProfile.id !== target.profileId
  ) {
    throw new ProjectExportError(target.errorMessage, findings);
  }
  validatedTargetPreset.set(document, preset.target);
  return {
    canonical,
    validation: {
      document,
      profile: document.formatProfile as Extract<ExportFormatProfile, { id: TProfileId }>,
      findings,
      animationCapabilities: deepFreeze(animationCapabilities),
    },
  };
};

export const gltfValidationTarget = Object.freeze({
  profileId: 'gltf.2',
  errorMessage: 'glTF 2.0 export validation failed.',
} as const);
