import { compareText } from '@ashfox/internal-contracts';
import type { AssetId, ProjectDocument, TextureAsset } from '../../model';
import type { TextureMapRole } from '../../model/texture';
import { resourceToken } from '../../resourceToken';
import type { ExportFormatProfile } from '../../model/exportFormat';
import { exportProfileForAdapter } from '../compatibility';
import { readExportAdapterInput, type ExportAdapterInput } from '../../project/exportInput';
import { bakeMirroredBoneFrames } from './mirrorBake';

/** A transient Minecraft resource binding derived immediately for delivery. */
export interface BaseTextureBinding {
  readonly mapRole: Extract<TextureMapRole, 'baseColor'>;
  readonly sourceId: string;
}

export interface MinecraftTextureBinding extends BaseTextureBinding {
  key: string;
  resource: { namespace: string; path: string };
  extension: 'png';
  particle?: boolean;
}

export interface ExportTextureAsset extends TextureAsset {
  minecraft?: MinecraftTextureBinding;
}

/** Target-shaped transient view consumed only by delivery adapters. */
export interface ExportAdaptedDocument extends Omit<ProjectDocument, 'textures'> {
  formatProfile: ExportFormatProfile;
  textures: Readonly<Record<AssetId, ExportTextureAsset>>;
  /** Delivery-only transforms applied after canonical compilation. */
  deliveryAdaptation?: {
    readonly sceneTranslation?: readonly [number, number, number];
    /** Actor bones whose mirror scale was folded into descendants, top-down. */
    readonly mirroredBoneIds?: readonly string[];
  };
}

export const assertCanonicalExportInput = (document: ProjectDocument): void => {
  if (
    'formatProfile' in document ||
    'deliveryAdaptation' in document ||
    Object.values(document.textures).some((texture) => 'minecraft' in texture)
  )
    throw new TypeError('Export requires a canonical project without delivery fields.');
};

/**
 * Canonical model space puts the floor at y=0 with x/z centred on the origin
 * (the glTF and Bedrock anchor). Java block space spans 0..16 from the block
 * corner, so delivery applies one fixed rule: x/z +8, y +0. Authored vertical
 * and off-centre placement is preserved; anything leaving -16..32 is reported
 * by the target check as format.coordinate_overflow instead of being moved.
 */
const JAVA_BLOCK_SCENE_TRANSLATION = Object.freeze([8, 0, 8] as const);

const javaBlockScene = (scene: ProjectDocument['scene']): ProjectDocument['scene'] => ({
  ...scene,
  nodes: Object.fromEntries(
    Object.entries(scene.nodes).map(([id, node]) => {
      if (node.kind !== 'cube' && node.kind !== 'plane') return [id, node];
      return [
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
      ];
    }),
  ),
});

const profileKind = (
  profile: Exclude<ExportFormatProfile, { id: 'gltf.2' }>,
): 'block' | 'item' | 'entity' =>
  profile.id === 'minecraft.java_block'
    ? profile.modelKind
    : profile.id === 'minecraft.bedrock'
      ? profile.geometryKind
      : profile.assetKind;

const adapterTextures = (
  document: ProjectDocument,
  profile: ExportFormatProfile,
): ExportAdaptedDocument['textures'] => {
  if (profile.id === 'gltf.2') return document.textures;
  return Object.fromEntries(
    Object.entries(document.textures)
      .sort(([left], [right]) => compareText(left, right))
      .map(([id, texture], index) => [
        id,
        {
          ...texture,
          minecraft: createMinecraftTextureBinding(
            {
              namespace: profile.namespace,
              kind: profileKind(profile),
              modelPath: profile.modelPath,
            },
            id,
            index,
          ),
        },
      ]),
  );
};

const createMinecraftTextureBinding = (
  location: {
    namespace: string;
    kind: 'block' | 'item' | 'entity';
    modelPath: string;
  },
  id: string,
  ordinal: number,
): MinecraftTextureBinding => {
  const token = resourceToken(id, 'texture');
  const suffix = ordinal === 0 ? '' : `_${token}`;
  // Block textures live under an ashfox-owned folder so a block id that matches a
  // vanilla one (minecraft:stone) never replaces the shared block/stone texture.
  const folder = location.kind === 'block' ? 'block/ashfox' : location.kind;
  return {
    mapRole: 'baseColor',
    sourceId: id,
    key: ordinal === 0 ? 'base' : `${token}_${ordinal}`,
    resource: {
      namespace: location.namespace,
      path: `${folder}/${location.modelPath}${suffix}`,
    },
    extension: 'png',
    particle: ordinal === 0,
  };
};

/** Builds a non-persisted target view immediately before export. */
export function adaptProjectForExport(
  canonical: ProjectDocument,
  input: ExportAdapterInput,
): ExportAdaptedDocument {
  if (arguments.length !== 2)
    throw new TypeError('adaptProjectForExport expects a document and closed adapter input.');
  assertCanonicalExportInput(canonical);
  const profile = exportProfileForAdapter(readExportAdapterInput(input));
  if (!profile) throw new TypeError('exportAdapter.target: Unsupported current target.');
  const sceneTranslation =
    profile.id === 'minecraft.java_block' ? JAVA_BLOCK_SCENE_TRANSLATION : null;
  const actor = profile.id === 'minecraft.bedrock' || profile.id === 'minecraft.java.geckolib5';
  const mirror = actor ? bakeMirroredBoneFrames(canonical) : null;
  if (mirror && mirror.bakedBoneIds.length > 0) {
    return {
      ...mirror.document,
      formatProfile: profile,
      textures: adapterTextures(mirror.document, profile),
      deliveryAdaptation: {
        mirroredBoneIds: mirror.bakedBoneIds,
      },
    };
  }
  return {
    ...canonical,
    formatProfile: profile,
    textures: adapterTextures(canonical, profile),
    ...(sceneTranslation
      ? {
          scene: javaBlockScene(canonical.scene),
          deliveryAdaptation: { sceneTranslation },
        }
      : {}),
  };
}
