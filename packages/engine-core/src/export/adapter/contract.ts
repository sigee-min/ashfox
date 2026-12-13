import type { TextureMapRole } from '../../model/texture';

/** A transient Minecraft resource binding derived immediately for delivery. */
export interface BaseTextureBinding {
  readonly mapRole: Extract<TextureMapRole, 'baseColor'>;
  readonly sourceId: string;
}

export interface MinecraftTextureBinding extends BaseTextureBinding {
  key: string;
  resource: MinecraftResourceLocation;
  extension: 'png';
  particle?: boolean;
}

interface MinecraftResourceLocation {
  namespace: string;
  path: string;
}
