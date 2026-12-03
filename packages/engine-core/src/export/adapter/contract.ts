/** A transient Minecraft resource binding derived immediately for delivery. */
export interface MinecraftTextureBinding {
  key: string;
  resource: MinecraftResourceLocation;
  extension: 'png';
  particle?: boolean;
}

interface MinecraftResourceLocation {
  namespace: string;
  path: string;
}
