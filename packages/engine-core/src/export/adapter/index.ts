import { compareText } from '@ashfox/internal-contracts';
import type { AssetId, ProjectDocument, TextureAsset } from '../../model';
import { resourceToken } from '../../resourceToken';
import type { ExportFormatProfile } from '../../model/exportFormat';
import type { MinecraftTextureBinding } from './contract';
import { type ExportPreset } from '../compatibility';
import { exportProfileForAdapter } from '../compatibility/profiles';
import { readExportAdapterInput, type ExportAdapterInput } from '../../project/exportInput';
import { bakeMirroredBoneFrames, unbakeMirroredBoneFrames, type FoldedCube } from './mirrorBake';

/**
 * Ephemeral delivery configuration.  It is deliberately not part of the
 * persisted project: changing a delivery target cannot alter compiler-owned
 * geometry, texture layout, authoring evidence, or animation state.
 */
interface ResolvedExportAdapter {
  target: ExportPreset;
  profile: ExportFormatProfile;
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
    /** Authored UV mode and exact X bounds of each cube the fold rewrote. */
    readonly mirroredCubes?: Readonly<Record<string, FoldedCube>>;
  };
}

type DeliveryShapedProject = ProjectDocument & {
  formatProfile?: unknown;
  deliveryAdaptation?: unknown;
  textures: Readonly<Record<AssetId, ExportTextureAsset>>;
};

const canonicalTextureAssets = (
  textures: Readonly<Record<AssetId, ExportTextureAsset>>,
): Record<AssetId, TextureAsset> =>
  Object.fromEntries(
    Object.entries(textures).map(([id, texture]) => {
      const { minecraft: _minecraft, ...canonicalTexture } = texture;
      return [id, canonicalTexture];
    }),
  );

/**
 * Strips delivery-only fields even if a caller accidentally supplies a prior
 * adapter view. This makes each target selection a fresh projection from
 * canonical project authority, never a conversion from another target.
 */
/** Fails closed: a present but malformed fold record must not pass as canonical. */
const deliveryMirroredBoneIds = (adaptation: unknown): readonly string[] => {
  if (typeof adaptation !== 'object' || adaptation === null) return [];
  if (!('mirroredBoneIds' in adaptation)) return [];
  const ids = adaptation.mirroredBoneIds;
  if (!Array.isArray(ids) || !ids.every((id: unknown) => typeof id === 'string')) {
    throw new TypeError('deliveryAdaptation.mirroredBoneIds must be a list of bone ids.');
  }
  return ids as readonly string[];
};

const isFinitePair = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((v: unknown) => typeof v === 'number' && Number.isFinite(v));

const isFoldedCube = (value: unknown): value is FoldedCube => {
  if (typeof value !== 'object' || value === null) return false;
  const cube = value as Record<string, unknown>;
  return (
    typeof cube['boxUv'] === 'boolean' &&
    typeof cube['mirror'] === 'boolean' &&
    (cube['uvOffset'] === undefined || isFinitePair(cube['uvOffset'])) &&
    isFinitePair(cube['spanX'])
  );
};

/** Fails closed like the bone list: a malformed cube record must not pass as canonical. */
const deliveryMirroredCubes = (adaptation: unknown): Readonly<Record<string, FoldedCube>> => {
  if (typeof adaptation !== 'object' || adaptation === null) return {};
  if (!('mirroredCubes' in adaptation)) return {};
  const record = adaptation.mirroredCubes;
  if (
    typeof record !== 'object' ||
    record === null ||
    Array.isArray(record) ||
    !Object.values(record).every(isFoldedCube)
  ) {
    throw new TypeError('deliveryAdaptation.mirroredCubes must map cube ids to fold records.');
  }
  return record as Readonly<Record<string, FoldedCube>>;
};

const canonicalProjectFromDeliveryShape = (document: DeliveryShapedProject): ProjectDocument => {
  const {
    formatProfile: _formatProfile,
    deliveryAdaptation: _deliveryAdaptation,
    textures,
    ...canonicalFields
  } = document;
  const canonical = {
    ...canonicalFields,
    textures: canonicalTextureAssets(textures),
  } as ProjectDocument;
  const translation =
    typeof _deliveryAdaptation === 'object' &&
    _deliveryAdaptation !== null &&
    'sceneTranslation' in _deliveryAdaptation &&
    Array.isArray(_deliveryAdaptation.sceneTranslation) &&
    _deliveryAdaptation.sceneTranslation.length === 3 &&
    _deliveryAdaptation.sceneTranslation.every(
      (value: unknown) => typeof value === 'number' && Number.isFinite(value),
    )
      ? (_deliveryAdaptation.sceneTranslation as [number, number, number])
      : null;
  const mirrored = deliveryMirroredBoneIds(_deliveryAdaptation);
  const unmirrored = unbakeMirroredBoneFrames(
    canonical,
    mirrored,
    deliveryMirroredCubes(_deliveryAdaptation),
  );
  return translation
    ? {
        ...unmirrored,
        scene: translatedScene(
          unmirrored.scene,
          translation.map((value) => -value) as [number, number, number],
        ),
      }
    : unmirrored;
};

/**
 * Canonical model space puts the floor at y=0 with x/z centred on the origin
 * (the glTF and Bedrock anchor). Java block space spans 0..16 from the block
 * corner, so delivery applies one fixed rule: x/z +8, y +0. Authored vertical
 * and off-centre placement is preserved; anything leaving -16..32 is reported
 * by the target check as format.coordinate_overflow instead of being moved.
 */
const JAVA_BLOCK_SCENE_TRANSLATION = Object.freeze([8, 0, 8] as const);

const translatedScene = (
  scene: ProjectDocument['scene'],
  translation: readonly [number, number, number],
): ProjectDocument['scene'] => ({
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
            position: node.transform.position.map((value, axis) => value + translation[axis]!) as [
              number,
              number,
              number,
            ],
          },
        },
      ];
    }),
  ),
});

/** Removes ephemeral delivery data before canonical validation or persistence. */
export const canonicalProjectFromExportAdapter = (
  document: ExportAdaptedDocument,
): ProjectDocument => canonicalProjectFromDeliveryShape(document);

const isMinecraftProfile = (
  profile: ExportFormatProfile,
): profile is Extract<
  ExportFormatProfile,
  {
    id: 'minecraft.java_block' | 'minecraft.bedrock' | 'minecraft.java.geckolib5';
  }
> =>
  profile.id === 'minecraft.java_block' ||
  profile.id === 'minecraft.bedrock' ||
  profile.id === 'minecraft.java.geckolib5';

const profileKind = (
  profile: Extract<
    ExportFormatProfile,
    {
      id: 'minecraft.java_block' | 'minecraft.bedrock' | 'minecraft.java.geckolib5';
    }
  >,
): 'block' | 'item' | 'entity' =>
  profile.id === 'minecraft.java_block'
    ? profile.modelKind
    : profile.id === 'minecraft.bedrock'
      ? profile.geometryKind
      : profile.assetKind;

function resolveExportAdapter(input: ExportAdapterInput): ResolvedExportAdapter {
  if (arguments.length !== 1)
    throw new TypeError('resolveExportAdapter expects closed adapter input.');
  const snapshot = readExportAdapterInput(input);
  const profile = exportProfileForAdapter(snapshot);
  if (!profile) {
    throw new TypeError('exportAdapter.target: Unsupported current target.');
  }
  return { target: snapshot.target, profile };
}

const adapterTextures = (
  document: ProjectDocument,
  profile: ExportFormatProfile,
): ExportAdaptedDocument['textures'] => {
  if (!isMinecraftProfile(profile)) return document.textures;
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
  document: ProjectDocument,
  input: ExportAdapterInput,
): ExportAdaptedDocument {
  if (arguments.length !== 2)
    throw new TypeError('adaptProjectForExport expects a document and closed adapter input.');
  const canonical = canonicalProjectFromDeliveryShape(document as DeliveryShapedProject);
  return adaptCanonicalProjectForExport(canonical, input);
}

/** Project a canonical document without undoing delivery transforms. */
export function adaptCanonicalProjectForExport(
  canonical: ProjectDocument,
  input: ExportAdapterInput,
): ExportAdaptedDocument {
  const adapter = resolveExportAdapter(input);
  const sceneTranslation =
    adapter.profile.id === 'minecraft.java_block' ? JAVA_BLOCK_SCENE_TRANSLATION : null;
  const actor =
    adapter.profile.id === 'minecraft.bedrock' || adapter.profile.id === 'minecraft.java.geckolib5';
  const mirror = actor ? bakeMirroredBoneFrames(canonical) : null;
  if (mirror && mirror.bakedBoneIds.length > 0) {
    return {
      ...mirror.document,
      formatProfile: adapter.profile,
      textures: adapterTextures(mirror.document, adapter.profile),
      deliveryAdaptation: {
        mirroredBoneIds: mirror.bakedBoneIds,
        ...(Object.keys(mirror.cubes).length > 0 ? { mirroredCubes: mirror.cubes } : {}),
      },
    };
  }
  return {
    ...canonical,
    formatProfile: adapter.profile,
    textures: adapterTextures(canonical, adapter.profile),
    ...(sceneTranslation
      ? {
          scene: translatedScene(canonical.scene, sceneTranslation),
          deliveryAdaptation: { sceneTranslation },
        }
      : {}),
  };
}
