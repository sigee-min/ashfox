import { deepFreeze } from '../immutable';
import type { Vec3 } from './identity';

export const EXPORT_TARGET_DEFINITIONS = deepFreeze([
  {
    target: 'geckolib5',
    label: 'GeckoLib 5',
    animationSupport: 'actor',
    profile: {
      id: 'minecraft.java.geckolib5',
      minecraftVersion: '26.2',
      geometryFormatVersion: '1.12.0',
      animationFormatVersion: '1.8.0',
      assetKind: 'entity',
    },
    artifact: {
      rootPath: 'src/main/resources',
      primaryKind: 'json',
      primaryRole: 'geometry',
      primaryContentType: 'application/json',
      primarySuffix: '.geo.json',
    },
  },
  {
    target: 'java_block',
    label: 'Java block',
    animationSupport: 'none',
    profile: {
      id: 'minecraft.java_block',
      minecraftVersion: '26.2',
      resourcePackFormat: 88,
      modelKind: 'block',
      // Vanilla block/block supplies the gui/hand/ground/fixed display transforms.
      parent: 'minecraft:block/block',
    },
    artifact: {
      rootPath: 'resource-pack',
      primaryKind: 'json',
      primaryRole: 'model',
      primaryContentType: 'application/json',
      primarySuffix: '.json',
    },
  },
  {
    target: 'bedrock',
    label: 'Bedrock geometry',
    animationSupport: 'actor',
    profile: {
      id: 'minecraft.bedrock',
      minecraftVersion: '26.45',
      geometryFormatVersion: '1.21.0',
      animationFormatVersion: '1.8.0',
      geometryKind: 'entity',
    },
    artifact: {
      rootPath: 'bedrock-resource-pack-assets',
      primaryKind: 'json',
      primaryRole: 'geometry',
      primaryContentType: 'application/json',
      primarySuffix: '.geo.json',
    },
  },
  {
    target: 'glb',
    label: 'GLB',
    animationSupport: 'scene',
    profile: {
      id: 'gltf.2',
      version: '2.0',
      container: 'glb',
      imageStorage: 'embedded',
    },
    artifact: {
      rootPath: 'gltf',
      primaryKind: 'binary',
      primaryRole: 'model',
      primaryContentType: 'model/gltf-binary',
      primarySuffix: '.glb',
    },
  },
] as const);

export type ExportTargetDefinition = (typeof EXPORT_TARGET_DEFINITIONS)[number];
export type ExportPreset = ExportTargetDefinition['target'];
export type ExportTargetId = ExportTargetDefinition['profile']['id'];

export const EXPORT_PRESETS: readonly ExportPreset[] = Object.freeze(
  EXPORT_TARGET_DEFINITIONS.map((entry) => entry.target),
);

const MINECRAFT_NAMESPACE = /^[a-z0-9_.-]+$/;
const MINECRAFT_MODEL_PATH = /^[a-z0-9_./-]+$/;
const GLTF_MODEL_PATH = /^[A-Za-z0-9_./-]+$/;

/** Java block ids name the blockstate; the exporter owns the models/block/ folder. */
const JAVA_BLOCK_RESERVED_PREFIX = /^(?:block|item)\//;

const isMinecraftExportPreset = (target: ExportPreset): boolean =>
  target === 'bedrock' || target === 'geckolib5' || target === 'java_block';

export const isExportNamespaceValid = (target: ExportPreset, value: string): boolean =>
  !isMinecraftExportPreset(target) || MINECRAFT_NAMESPACE.test(value);

export const isExportModelPathValid = (target: ExportPreset, value: string): boolean => {
  const pattern = target === 'glb' ? GLTF_MODEL_PATH : MINECRAFT_MODEL_PATH;
  return (
    pattern.test(value) &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('..') &&
    !(target === 'java_block' && JAVA_BLOCK_RESERVED_PREFIX.test(value)) &&
    (target === 'glb' ? !/\.(?:gltf|glb|bin)$/i.test(value) : !value.endsWith('.json'))
  );
};

/**
 * Target-specific shape used only while an already-compiled project is
 * delivered to an external runtime. It is never persisted in a project.
 */
type BaseProfileFor<TTarget extends ExportPreset> = Extract<
  ExportTargetDefinition,
  { target: TTarget }
>['profile'];

export type MinecraftJavaBlockExportProfile = Readonly<
  Omit<BaseProfileFor<'java_block'>, 'parent'> & {
    namespace: string;
    modelPath: string;
    parent?: string;
    ambientOcclusion?: boolean;
    guiLight?: 'front' | 'side';
  }
>;

export type MinecraftBedrockExportProfile = Readonly<
  BaseProfileFor<'bedrock'> & {
    namespace: string;
    modelPath: string;
    animationPath: string;
    geometryIdentifier: string;
    visibleBounds?: {
      width: number;
      height: number;
      offset: Vec3;
    };
  }
>;

export type MinecraftJavaGeckoLib5ExportProfile = Readonly<
  BaseProfileFor<'geckolib5'> & {
    namespace: string;
    modelPath: string;
    animationPath: string;
    geometryIdentifier: string;
    visibleBounds?: {
      width: number;
      height: number;
      offset: Vec3;
    };
  }
>;

export type Gltf2ExportProfile = Readonly<
  BaseProfileFor<'glb'> & {
    modelPath: string;
    copyright?: string;
  }
>;

export type ExportFormatProfile =
  | MinecraftJavaBlockExportProfile
  | MinecraftBedrockExportProfile
  | MinecraftJavaGeckoLib5ExportProfile
  | Gltf2ExportProfile;
