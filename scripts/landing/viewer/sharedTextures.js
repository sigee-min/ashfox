import { LoaderUtils } from 'three';

/**
 * GLTFLoader plugin that shares textures whose images are external URIs across parses.
 * Every world chunk GLB references the same terrain atlas PNGs; without this each chunk
 * would decode and upload its own copy. Embedded and data-URI images keep the default
 * per-parse path. A shared texture leaves the cache when it is disposed, so the next
 * load after a model swap decodes it again.
 */
const sharedTextures = new Map();

const textureKey = (parser, textureIndex) => {
  const json = parser.json;
  const def = json.textures?.[textureIndex];
  const source = def?.source;
  const uri = source === undefined ? undefined : json.images?.[source]?.uri;
  if (source === undefined || !uri || uri.startsWith('data:')) return null;
  const sampler = def.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null);
  const rawUrl = LoaderUtils.resolveURL(uri, parser.options.path ?? '');
  const url = parser.options.manager?.resolveURL
    ? parser.options.manager.resolveURL(rawUrl)
    : rawUrl;
  return { key: `${url}#${JSON.stringify(sampler)}`, source, uri, resolvedUrl: url };
};

export const sharedTexturePlugin = (parser) => ({
  name: 'ashfox_shared_textures',
  loadTexture(textureIndex) {
    const ref = textureKey(parser, textureIndex);
    if (!ref) return null;
    const hit = sharedTextures.get(ref.key);
    if (hit) return hit;
    const loader = parser.options.manager.getHandler(ref.uri) ?? parser.textureLoader;
    const imgDef = parser.json.images?.[ref.source];
    if (imgDef && ref.resolvedUrl !== ref.uri) imgDef.uri = ref.resolvedUrl;
    let pending;
    try {
      pending = parser.loadTextureImage(textureIndex, ref.source, loader).then((texture) => {
        if (!texture) {
          if (sharedTextures.get(ref.key) === pending) sharedTextures.delete(ref.key);
          return null;
        }
        texture.addEventListener('dispose', () => {
          if (sharedTextures.get(ref.key) === pending) sharedTextures.delete(ref.key);
        });
        return texture;
      });
    } finally {
      if (imgDef) imgDef.uri = ref.uri;
    }
    sharedTextures.set(ref.key, pending);
    return pending;
  },
});

/** Registers {@link sharedTexturePlugin} on a GLTFLoader and returns it. */
export const registerSharedTextures = (loader) => loader.register(sharedTexturePlugin);
