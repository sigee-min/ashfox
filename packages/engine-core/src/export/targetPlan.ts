import { compareText, isDenseContractArray } from '@ashfox/internal-contracts';
import type { ProjectAnimationCapabilityReport } from '../animation/capability/types';
import { deepFreeze, isFullyFrozen } from '../immutable';
import {
  isSealedCanonicalTextureRaster,
  sealCanonicalBoneFrame,
  type ProjectDocument,
} from '../model';
import {
  EXPORT_TARGET_DEFINITIONS,
  type ExportFormatProfile,
  type ExportPreset,
  type ExportTargetDefinition,
  type Gltf2ExportProfile,
  type MinecraftBedrockExportProfile,
  type MinecraftJavaBlockExportProfile,
  type MinecraftJavaGeckoLib5ExportProfile,
} from '../model/exportFormat';
import { PBR_MAP_KEYS, type TextureAsset } from '../model/texture';
import type { AssetBuildIdentity } from '../project/asset';
import {
  javaBlockModelOptions,
  readExportAdapterInput,
  type ExportAdapterInput,
} from '../project/exportInput';
import { ownedCopy, publishReadonly, type ReadonlyUint8Array } from '../readonlyBuffer';
import { resourceToken } from '../resourceToken';
import { effectivelyVisibleSceneNodeIds } from '../sceneVisibility';
import { createValidationContext } from '../validation/context';
import type { FindingSink, InvariantFinding } from '../validation/contract';
import { validatePbrMapRaster } from '../validation/document/textures';
import { validateProjectDocument } from '../validation/project/validate';
import { bakeMirroredBoneFrames } from './adapter/mirrorBake';
import {
  ProjectExportError,
  type ExportAdaptedDocument,
  type ExportTextureAsset,
} from './contract';
import { validateMinecraftActorProfile } from './targetCheck/actor';
import { validateAnimationExportCapabilities } from './targetCheck/animation';
import { validateJavaBlockProfile } from './targetCheck/block';
import { validateGltfProfile } from './targetCheck/gltf';

export type { ExportPreset };

export interface ExportProfileByPreset {
  readonly glb: Gltf2ExportProfile;
  readonly java_block: MinecraftJavaBlockExportProfile;
  readonly bedrock: MinecraftBedrockExportProfile;
  readonly geckolib5: MinecraftJavaGeckoLib5ExportProfile;
}

type AdapterInputFor<TTarget extends ExportPreset> = Extract<
  ExportAdapterInput,
  { target: TTarget }
>;

export interface ExportTargetBinding<TTarget extends ExportPreset = ExportPreset> {
  readonly preset: TTarget;
  readonly definition: ExportTargetDefinition;
  readonly target: Readonly<{ readonly id: ExportFormatProfile['id']; readonly version: string }>;
  readonly artifact: Extract<ExportTargetDefinition, { target: TTarget }>['artifact'];
  readonly animationLabel: 'glTF' | 'Bedrock' | 'GeckoLib 5' | null;
  readonly validationErrorMessage: string;
  readonly textureLayout: 'bedrock' | 'java' | null;
  readonly textureKind: 'block' | 'item' | 'entity' | null;
  readonly omitsLocators: boolean;
  readonly normalizesAnimationNames: boolean;
  adaptScene(canonical: ProjectDocument): {
    readonly document: ProjectDocument;
    readonly deliveryAdaptation?: ExportAdaptedDocument['deliveryAdaptation'];
  };
  validate(
    document: ExportAdaptedDocument,
    visibleNodeIds: ReadonlySet<string>,
    add: FindingSink,
  ): void;
}

export interface ValidatedExportPlan<TTarget extends ExportPreset = ExportPreset> {
  readonly binding: ExportTargetBinding<TTarget>;
  readonly canonical: ProjectDocument;
  readonly document: ExportAdaptedDocument<ExportProfileByPreset[TTarget]>;
  readonly profile: ExportProfileByPreset[TTarget];
  readonly build: AssetBuildIdentity;
  readonly findings: readonly InvariantFinding[];
  readonly animationCapabilities: ProjectAnimationCapabilityReport;
  readonly visibleNodeIds: ReadonlySet<string>;
  readonly orderedTextures: readonly ExportTextureAsset[];
}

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

const JAVA_BLOCK_SCENE_TRANSLATION = Object.freeze([8, 0, 8] as const);

const adaptJavaBlockScene = (canonical: ProjectDocument) => ({
  document: {
    ...canonical,
    scene: {
      ...canonical.scene,
      nodes: Object.fromEntries(
        Object.entries(canonical.scene.nodes).map(([id, node]) =>
          node.kind !== 'cube' && node.kind !== 'plane'
            ? [id, node]
            : [
                id,
                {
                  ...node,
                  transform: {
                    ...node.transform,
                    position: node.transform.position.map(
                      (value, axis) => value + JAVA_BLOCK_SCENE_TRANSLATION[axis]!,
                    ) as [number, number, number],
                  },
                },
              ],
        ),
      ),
    },
  },
  deliveryAdaptation: { sceneTranslation: JAVA_BLOCK_SCENE_TRANSLATION },
});

const adaptActorScene = (canonical: ProjectDocument) => {
  const mirror = bakeMirroredBoneFrames(canonical);
  return mirror.bakedBoneIds.length > 0
    ? { document: mirror.document, deliveryAdaptation: { mirroredBoneIds: mirror.bakedBoneIds } }
    : { document: canonical };
};

const defFor = <TTarget extends ExportPreset>(
  preset: TTarget,
): Extract<ExportTargetDefinition, { target: TTarget }> => {
  const entry = EXPORT_TARGET_DEFINITIONS.find((d) => d.target === preset);
  if (!entry) throw new ExportTargetContractError('exportTargets', `Missing "${preset}".`);
  return entry as Extract<ExportTargetDefinition, { target: TTarget }>;
};

const targetOf = <TTarget extends ExportPreset>(
  def: Extract<ExportTargetDefinition, { target: TTarget }>,
) =>
  Object.freeze({
    id: def.profile.id as ExportProfileByPreset[TTarget]['id'],
    version: def.profile.id === 'gltf.2' ? def.profile.version : def.profile.minecraftVersion,
  });

const buildActorFields = (input: AdapterInputFor<'bedrock' | 'geckolib5'>) => ({
  namespace: input.namespace,
  modelPath: input.modelPath,
  animationPath: input.modelPath,
  geometryIdentifier: `geometry.${input.modelPath.split('/').join('.')}`,
});

const PROFILE_BUILDERS: Readonly<{
  readonly [K in ExportPreset]: (input: AdapterInputFor<K>) => ExportProfileByPreset[K];
}> = Object.freeze({
  glb: (input) => ({ ...defFor('glb').profile, modelPath: input.modelPath }),
  java_block: (input) => ({
    ...defFor('java_block').profile,
    namespace: input.namespace,
    modelPath: input.modelPath,
    ...javaBlockModelOptions(input),
  }),
  bedrock: (input) => ({ ...defFor('bedrock').profile, ...buildActorFields(input) }),
  geckolib5: (input) => ({ ...defFor('geckolib5').profile, ...buildActorFields(input) }),
});

const [glbDef, javaDef, bedrockDef, geckoDef] = [
  defFor('glb'),
  defFor('java_block'),
  defFor('bedrock'),
  defFor('geckolib5'),
];

export const EXPORT_TARGET_BINDINGS: Readonly<{
  readonly [K in ExportPreset]: ExportTargetBinding<K>;
}> = Object.freeze({
  glb: {
    preset: 'glb',
    definition: glbDef,
    target: targetOf(glbDef),
    artifact: glbDef.artifact,
    animationLabel: 'glTF',
    validationErrorMessage: 'glTF 2.0 export validation failed.',
    textureLayout: null,
    textureKind: null,
    omitsLocators: false,
    normalizesAnimationNames: false,
    adaptScene: (canonical) => ({ document: canonical }),
    validate: validateGltfProfile,
  },
  java_block: {
    preset: 'java_block',
    definition: javaDef,
    target: targetOf(javaDef),
    artifact: javaDef.artifact,
    animationLabel: null,
    validationErrorMessage: 'Minecraft Java export validation failed.',
    textureLayout: 'java',
    textureKind: 'block',
    omitsLocators: true,
    normalizesAnimationNames: false,
    adaptScene: adaptJavaBlockScene,
    validate: validateJavaBlockProfile,
  },
  bedrock: {
    preset: 'bedrock',
    definition: bedrockDef,
    target: targetOf(bedrockDef),
    artifact: bedrockDef.artifact,
    animationLabel: 'Bedrock',
    validationErrorMessage: 'Minecraft Bedrock export validation failed.',
    textureLayout: 'bedrock',
    textureKind: 'entity',
    omitsLocators: false,
    normalizesAnimationNames: true,
    adaptScene: adaptActorScene,
    validate: (doc, vis, add) => validateMinecraftActorProfile(doc, vis, add, 'Bedrock'),
  },
  geckolib5: {
    preset: 'geckolib5',
    definition: geckoDef,
    target: targetOf(geckoDef),
    artifact: geckoDef.artifact,
    animationLabel: 'GeckoLib 5',
    validationErrorMessage: 'GeckoLib 5 export validation failed.',
    textureLayout: 'java',
    textureKind: 'entity',
    omitsLocators: false,
    normalizesAnimationNames: true,
    adaptScene: adaptActorScene,
    validate: (doc, vis, add) => validateMinecraftActorProfile(doc, vis, add, 'GeckoLib 5'),
  },
});
Object.values(EXPORT_TARGET_BINDINGS).forEach((binding) => Object.freeze(binding));

const exportTargetBindingFor = <TTarget extends ExportPreset>(
  preset: TTarget,
): ExportTargetBinding<TTarget> => {
  if (typeof preset !== 'string' || !Object.hasOwn(EXPORT_TARGET_BINDINGS, preset)) {
    throw new ExportTargetContractError(
      'exportAdapter.target',
      `Unknown export target "${String(preset)}".`,
    );
  }
  return EXPORT_TARGET_BINDINGS[preset];
};

export const requiredJavaResourcePackFormat = (
  target: ExportPreset,
): readonly [number, number] | null => {
  if (typeof target !== 'string' || !Object.hasOwn(EXPORT_TARGET_BINDINGS, target)) return null;
  const profile = EXPORT_TARGET_BINDINGS[target].definition.profile;
  return 'resourcePackFormat' in profile ? [profile.resourcePackFormat, 0] : null;
};

const assertCanonicalExportInput = (document: ProjectDocument): void => {
  if (
    'formatProfile' in document ||
    'deliveryAdaptation' in document ||
    Object.values(document.textures).some((texture) => 'minecraft' in texture)
  ) {
    throw new TypeError('Export requires a canonical project without delivery fields.');
  }
};

const adaptTextures = (
  document: ProjectDocument,
  profile: ExportFormatProfile,
  textureKind: 'block' | 'item' | 'entity' | null,
): ExportAdaptedDocument['textures'] => {
  if (textureKind === null || profile.id === 'gltf.2') return document.textures;
  const folder = textureKind === 'block' ? 'block/ashfox' : textureKind;
  return Object.fromEntries(
    Object.entries(document.textures)
      .sort(([left], [right]) => compareText(left, right))
      .map(([id, texture], ordinal) => {
        const token = resourceToken(id, 'texture');
        return [
          id,
          {
            ...texture,
            minecraft: {
              mapRole: 'baseColor' as const,
              sourceId: id,
              key: ordinal === 0 ? 'base' : `${token}_${ordinal}`,
              resource: {
                namespace: profile.namespace,
                path: `${folder}/${profile.modelPath}${ordinal === 0 ? '' : `_${token}`}`,
              },
              extension: 'png' as const,
              particle: ordinal === 0,
            },
          },
        ];
      }),
  );
};

/** Builds a non-persisted target view from an already-owned canonical document. */
export const adaptDocumentForTarget = <TTarget extends ExportPreset>(
  canonical: ProjectDocument,
  input: AdapterInputFor<TTarget>,
): {
  readonly binding: ExportTargetBinding<TTarget>;
  readonly document: ExportAdaptedDocument<ExportProfileByPreset[TTarget]>;
} => {
  assertCanonicalExportInput(canonical);
  const binding = exportTargetBindingFor(input.target);
  const profile = PROFILE_BUILDERS[input.target](input);
  const adapted = binding.adaptScene(canonical);
  return {
    binding,
    document: {
      ...adapted.document,
      formatProfile: profile,
      textures: adaptTextures(adapted.document, profile, binding.textureKind),
      ...(adapted.deliveryAdaptation ? { deliveryAdaptation: adapted.deliveryAdaptation } : {}),
    },
  };
};

const invalidData = (errorMessage: string, path: string, message: string): never => {
  throw new ProjectExportError(errorMessage, [
    { code: 'format.unsupported_data', severity: 'error', path, message },
  ]);
};

const validatePixelMaps = (
  textures: ProjectDocument['textures'],
  path: string,
  errorMessage: string,
): void => {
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

const ownTexture = (
  { raster, pbr, ...fields }: TextureAsset,
  pixels: Map<ReadonlyUint8Array, ReadonlyUint8Array>,
): TextureAsset => {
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

const ownDocument = (
  input: ProjectDocument,
  path: string,
  errorMessage: string,
): ProjectDocument => {
  const { textures, scene, animations, ...rest } = input;
  if (!textures) invalidData(errorMessage, `${path}.textures`, 'Missing texture records.');
  assertCanonicalExportInput(input);
  validatePixelMaps(textures, path, errorMessage);
  const ownedScene = isFullyFrozen(scene) ? scene : structuredClone(scene);
  if (ownedScene !== scene) {
    for (const node of Object.values(ownedScene.nodes)) {
      if (node.kind === 'bone') sealCanonicalBoneFrame(node);
    }
  }
  const pixels = new Map<ReadonlyUint8Array, ReadonlyUint8Array>();
  return deepFreeze({
    ...structuredClone(rest),
    scene: ownedScene,
    animations: isFullyFrozen(animations) ? animations : structuredClone(animations),
    textures: Object.fromEntries(
      Object.entries(textures).map(([id, texture]) => [id, ownTexture(texture, pixels)]),
    ),
  });
};

/** Resolves one immutable, validated export plan for a product and target. */
export const resolveExportTargetPlan = <TTarget extends ExportPreset = ExportPreset>(
  input: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity | ((canonical: ProjectDocument) => AssetBuildIdentity),
  options?: {
    readonly expectedTarget?: TTarget;
    readonly snapshot?: { readonly path: string; readonly errorMessage: string };
  },
): ValidatedExportPlan<TTarget> => {
  const parsedAdapter = readExportAdapterInput(adapter);
  const expectedBinding =
    options?.expectedTarget !== undefined
      ? exportTargetBindingFor(options.expectedTarget)
      : exportTargetBindingFor(parsedAdapter.target);
  const snapshotPath = options?.snapshot?.path ?? 'document';
  const snapshotError = options?.snapshot?.errorMessage ?? expectedBinding.validationErrorMessage;
  if (!isDenseContractArray(input.scene?.roots)) {
    invalidData(
      snapshotError,
      `${snapshotPath}.scene.roots`,
      'Export arrays must be dense and contain no extra fields.',
    );
  }
  const canonical = ownDocument(input, snapshotPath, snapshotError);
  const adapted = adaptDocumentForTarget(canonical, parsedAdapter as AdapterInputFor<TTarget>);
  const document = deepFreeze(adapted.document);
  const canonicalReport = validateProjectDocument(canonical);
  const adapterContext = createValidationContext();
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  adapted.binding.validate(document, visibleNodeIds, adapterContext.add);
  const animationCapabilities = validateAnimationExportCapabilities(
    document,
    visibleNodeIds,
    adapterContext.add,
    adapted.binding.animationLabel,
  );
  const findings = [...canonicalReport.findings, ...adapterContext.findings].sort(
    (left, right) => compareText(left.path, right.path) || compareText(left.code, right.code),
  );
  if (
    findings.some((finding) => finding.severity === 'error') ||
    (options?.expectedTarget !== undefined && parsedAdapter.target !== options.expectedTarget)
  ) {
    throw new ProjectExportError(expectedBinding.validationErrorMessage, findings);
  }
  const orderedTextures = Object.freeze(
    Object.values(document.textures).sort((left, right) => compareText(left.id, right.id)),
  );
  return Object.freeze({
    binding: adapted.binding,
    canonical,
    document,
    profile: document.formatProfile,
    build: typeof build === 'function' ? build(canonical) : build,
    findings: Object.freeze(findings),
    animationCapabilities: deepFreeze(animationCapabilities),
    visibleNodeIds,
    orderedTextures,
  });
};
