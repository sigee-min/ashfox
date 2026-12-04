import { compareText } from '@ashfox/internal-contracts';
import type { ExportAdaptedDocument } from '../adapter';
import type { ExportAdaptation } from '../contract';

export const sceneExportAdaptations = (
  document: ExportAdaptedDocument,
): readonly ExportAdaptation[] =>
  document.formatProfile.id === 'minecraft.java_block'
    ? Object.values(document.scene.nodes)
        .filter((node) => node.kind === 'locator')
        .sort((left, right) => compareText(left.id, right.id))
        .map((node) => ({
          code: 'scene.locator_unsupported',
          path: `scene.nodes.${node.id}`,
          message:
            'Java block models have no locator contract, so this export omits the locator while the ashfox project keeps it.',
        }))
    : [];

export const sceneExportConversions = (
  document: ExportAdaptedDocument,
): readonly ExportAdaptation[] => {
  const mirrored = (document.deliveryAdaptation?.mirroredBoneIds ?? []).map((id) => ({
    code: 'scene.mirror_baked_for_actor',
    path: `scene.nodes.${id}`,
    message:
      "Minecraft actor bones cannot carry a mirror scale, so this export reflects the bone's descendants instead; world geometry is unchanged.",
  }));
  const translation = document.deliveryAdaptation?.sceneTranslation;
  if (!translation || translation.every((value) => Math.abs(value) < 1e-9)) {
    return mirrored;
  }
  return [
    ...mirrored,
    {
      code: 'scene.java_block_origin',
      path: 'scene',
      message: `Java block delivery maps the model origin to the block corner by ${translation
        .map((value) => Number(value.toFixed(6)))
        .join(', ')} (x/z +8, y +0) without changing the canonical project.`,
    },
  ];
};
