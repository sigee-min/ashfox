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
  return texture.minecraft;
};

/** Materialize a Minecraft texture export file for Bedrock or Java resource-pack layouts. */
export const createTextureCopy = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  layout: MinecraftTexturePathLayout = 'java',
): MaterializedTextureFile => {
  const binding = minecraftTextureBinding(texture);
  const path =
    layout === 'bedrock'
      ? `textures/${binding.resource.path}.${binding.extension}`
      : `assets/${binding.resource.namespace}/textures/${binding.resource.path}.${binding.extension}`;
  return createTextureExportFile(document, texture, path);
};
