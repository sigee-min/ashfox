/**
 * Three.js sprite section: applies the pack `filter` / `pixelsPerUnit` hints and reads
 * `sprites/atlas.json`, whose `uv` is top-left origin (converted here for `flipY` textures).
 */
export const THREE_SPRITE_TYPES = [
  `export type AshfoxSpriteFilter = 'nearest' | 'linear';`,
  'export interface AshfoxNineSlice { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number; }',
  'export interface AshfoxSpriteAtlasFrame { readonly frame: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }; readonly uv: readonly [number, number, number, number]; readonly nineSlice?: AshfoxNineSlice; }',
  `export interface AshfoxSpriteAtlasDoc { readonly format: 'ashfox-sprite-atlas'; readonly version: 1; readonly uvOrigin: 'top-left'; readonly image: string; readonly width: number; readonly height: number; readonly padding: number; readonly sprites: Readonly<Record<string, AshfoxSpriteAtlasFrame>>; }`,
  'export interface AshfoxTextureLoaderLike { loadAsync(url: string): Promise<THREE.Texture>; }',
  'export interface AshfoxSprite { readonly id: string; readonly texture: THREE.Texture; readonly width: number; readonly height: number; readonly pixelsPerUnit: number; readonly worldSize: readonly [number, number]; readonly nineSlice?: AshfoxNineSlice; }',
  '/** `frameUv` returns [u0, v0, u1, v1] in three.js UV space (bottom-left origin, flipY texture). */',
  'export interface AshfoxSpriteAtlas { readonly texture: THREE.Texture; readonly doc: AshfoxSpriteAtlasDoc; frameUv(id: string): readonly [number, number, number, number] | undefined; }',
].join('\n');

export const THREE_SPRITE_HELPERS = [
  '/** Apply the pack filter hint: `nearest` keeps pixel art crisp with no mipmaps. */',
  `export function applyAshfoxSpriteFilter(texture: THREE.Texture, filter: AshfoxSpriteFilter): THREE.Texture {`,
  '  texture.colorSpace = THREE.SRGBColorSpace;',
  `  if (filter === 'nearest') { texture.magFilter = THREE.NearestFilter; texture.minFilter = THREE.NearestFilter; texture.generateMipmaps = false; }`,
  '  else { texture.magFilter = THREE.LinearFilter; texture.minFilter = THREE.LinearMipmapLinearFilter; texture.generateMipmaps = true; }',
  '  texture.needsUpdate = true; return texture;',
  '}',
  '/** Convert a top-left-origin atlas `uv` rect into three.js UV space for a `flipY` texture. */',
  'export function ashfoxAtlasUv(doc: AshfoxSpriteAtlasDoc, id: string): readonly [number, number, number, number] | undefined {',
  `  if (doc.uvOrigin !== 'top-left') throw new Error(\`Unsupported Ashfox atlas uvOrigin: \${String(doc.uvOrigin)}\`);`,
  '  const uv = doc.sprites[id]?.uv; return uv ? [uv[0], 1 - uv[3], uv[2], 1 - uv[1]] : undefined;',
  '}',
  'function spriteFilterOf(asset: AshfoxManifestAsset): AshfoxSpriteFilter {',
  `  if (asset.filter !== 'nearest' && asset.filter !== 'linear') throw new Error(\`Ashfox sprite "\${asset.id}" has no filter hint\`);`,
  '  return asset.filter;',
  '}',
].join('\n');

export const THREE_SPRITE_METHOD = [
  '  const textureLoader: AshfoxTextureLoaderLike = opts.textureLoader ?? new THREE.TextureLoader();',
  '  const loadSprite = async (id: string): Promise<AshfoxSprite> => {',
  '    const manifest = await getManifest(); const asset = manifest.assets.find((a) => a.id === id);',
  '    if (!asset || asset.kind !== "sprite" || !asset.image) throw new Error(`Ashfox sprite asset not found: ${id}`);',
  '    const ppu = asset.pixelsPerUnit; const width = asset.width; const height = asset.height;',
  '    if (!ppu || !width || !height) throw new Error(`Ashfox sprite "${id}" is missing size or pixelsPerUnit`);',
  '    const texture = applyAshfoxSpriteFilter(await textureLoader.loadAsync(resolveRelUrl(asset.image, manifest.baseUrl ?? opts.manifestUrl)), spriteFilterOf(asset));',
  '    return { id, texture, width, height, pixelsPerUnit: ppu, worldSize: [width / ppu, height / ppu], ...(asset.nineSlice ? { nineSlice: asset.nineSlice } : {}) };',
  '  };',
  '  const loadSpriteAtlas = async (): Promise<AshfoxSpriteAtlas> => {',
  '    const manifest = await getManifest(); const record = manifest.spriteAtlas;',
  '    if (!record) throw new Error("Ashfox manifest has no spriteAtlas");',
  '    if (!fetchFn) throw new Error("Missing fetchFn to load the sprite atlas");',
  '    const base = manifest.baseUrl ?? opts.manifestUrl;',
  '    const res = await fetchFn(resolveRelUrl(record.manifest.path, base)); if (!res.ok) throw new Error(`HTTP ${res.status}`);',
  '    const doc = (await res.json()) as AshfoxSpriteAtlasDoc;',
  '    const filters = new Set(manifest.assets.filter((a) => a.kind === "sprite" && doc.sprites[a.id]).map(spriteFilterOf));',
  '    if (filters.size !== 1) throw new Error("Ashfox sprite atlas needs one shared filter hint");',
  '    ashfoxAtlasUv(doc, "");',
  '    const texture = applyAshfoxSpriteFilter(await textureLoader.loadAsync(resolveRelUrl(record.image.path, base)), [...filters][0]!);',
  '    return { texture, doc, frameUv: (id: string) => ashfoxAtlasUv(doc, id) };',
  '  };',
].join('\n');
