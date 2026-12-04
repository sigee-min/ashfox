/**
 * Unity sprite section: builds a `Sprite` from the pack `filter`, `pixelsPerUnit` and 9-slice
 * hints, and converts top-left-origin `sprites/atlas.json` frames into Unity's bottom-left rects.
 */
export const CS_SPRITE_TYPES: readonly string[] = [
  '    [Serializable] public sealed class AshfoxNineSlice { public int left; public int right; public int top; public int bottom; }',
];

export const CS_SPRITE_METHODS: readonly string[] = [
  '        public Sprite CreateSprite(string id, Texture2D texture)',
  '        {',
  '            if (texture == null || !_assets.TryGetValue(id, out var entry) || entry.kind != "sprite") return null;',
  '            return CreateSprite(entry, texture, new Rect(0, 0, entry.width, entry.height));',
  '        }',
  '',
  '        /// <summary>Atlas frames are top-left origin; Unity rects start at the bottom-left.</summary>',
  '        public static Rect AtlasFrameRect(int x, int y, int w, int h, int atlasHeight) => new Rect(x, atlasHeight - y - h, w, h);',
  '',
  '        public Sprite CreateAtlasSprite(string id, Texture2D atlas, int x, int y, int w, int h)',
  '        {',
  '            if (atlas == null || !_assets.TryGetValue(id, out var entry) || entry.kind != "sprite") return null;',
  '            return CreateSprite(entry, atlas, AtlasFrameRect(x, y, w, h, atlas.height));',
  '        }',
  '',
  '        private static Sprite CreateSprite(AshfoxAssetEntry entry, Texture2D texture, Rect rect)',
  '        {',
  '            if (entry.filter != "nearest" && entry.filter != "linear") throw new InvalidOperationException($"Ashfox sprite {entry.id} has no filter hint");',
  '            if (entry.pixelsPerUnit <= 0f) throw new InvalidOperationException($"Ashfox sprite {entry.id} has no pixelsPerUnit");',
  '            texture.filterMode = entry.filter == "nearest" ? FilterMode.Point : FilterMode.Bilinear;',
  '            texture.wrapMode = TextureWrapMode.Clamp;',
  '            var s = entry.nineSlice;',
  '            var border = s != null ? new Vector4(s.left, s.bottom, s.right, s.top) : Vector4.zero;',
  '            return Sprite.Create(texture, rect, new Vector2(0.5f, 0.5f), entry.pixelsPerUnit, 0, SpriteMeshType.FullRect, border);',
  '        }',
  '',
];
