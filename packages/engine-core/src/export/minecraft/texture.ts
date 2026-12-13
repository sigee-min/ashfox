import type { ExportAdaptedDocument, ExportTextureAsset } from '../adapter';
import { createTextureExportFile, type MaterializedTextureFile } from '../texture';

type MinecraftTexturePathLayout = 'bedrock' | 'java';

/** Return the validated Minecraft binding for an adapted texture asset. */
export const minecraftTextureBinding = (
  texture: ExportTextureAsset,
): NonNullable<ExportTextureAsset['minecraft']> => {
  if (!texture.minecraft) {
    throw new Error(`Texture "${texture.id}" has no Minecraft binding.`);
  }
  if (texture.minecraft.mapRole !== 'baseColor' || texture.minecraft.sourceId !== texture.id)
    throw new TypeError(`Invalid Minecraft texture binding for ${texture.id}`);
  return texture.minecraft;
};

export const minecraftTexturePath = (
  binding: NonNullable<ExportTextureAsset['minecraft']>,
  layout: MinecraftTexturePathLayout,
): string => {
  const prefix = layout === 'bedrock' ? '' : `assets/${binding.resource.namespace}/`;
  return `${prefix}textures/${binding.resource.path}.${binding.extension}`;
};

/** Materialize a Minecraft texture export file for Bedrock or Java resource-pack layouts. */
export const createTextureCopy = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  layout: MinecraftTexturePathLayout = 'java',
): MaterializedTextureFile => {
  const binding = minecraftTextureBinding(texture);
  return createTextureExportFile(document, texture, minecraftTexturePath(binding, layout), binding);
};
