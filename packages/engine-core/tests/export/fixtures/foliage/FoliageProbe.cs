using System;
using System.IO;
using UnityEditor;
using UnityEngine;

public static class FoliageProbe
{
    public static void Check()
    {
        foreach (string name in new[] { "leaf", "flora" })
        {
            string path = "Assets/" + name + ".png";
            var importer = (TextureImporter)AssetImporter.GetAtPath(path);
            importer.isReadable = importer.mipmapEnabled = importer.sRGBTexture = true;
            importer.alphaIsTransparency = false;
            importer.textureCompression = TextureImporterCompression.Uncompressed;
            importer.mipmapFilter = TextureImporterMipFilter.BoxFilter;
            importer.SaveAndReimport();
            var texture = AssetDatabase.LoadAssetAtPath<Texture2D>(path);
            byte[] raw = File.ReadAllBytes(Path.Combine(Application.dataPath, "..", name + ".rgba"));
            if (texture.mipmapCount < 5) throw new Exception("Missing mip chain");
            for (int level = 0; level <= 4; level++)
                CheckLevel(texture, raw, level);
        }
    }

    static void CheckLevel(Texture2D texture, byte[] raw, int level)
    {
        int span = 1 << level, width = texture.width / span;
        var pixels = texture.GetPixels32(level);
        for (int y = 0; y < width; y++)
        for (int x = 0; x < width; x++)
        {
            Color32 p = pixels[(width - 1 - y) * width + x];
            int start = 4 * (y * texture.width + x) * span;
            if (level == 0 && (p.r != raw[start] || p.g != raw[start + 1] || p.b != raw[start + 2]))
                throw new Exception("Straight RGB changed on import");
            int sum = 0;
            for (int j = 0; j < span; j++)
            for (int i = 0; i < span; i++)
                sum += raw[start + 4 * (j * texture.width + i) + 3];
            if (Math.Abs(p.a - sum / (double)(span * span)) > level)
                throw new Exception("Coverage mismatch at mip " + level);
        }
    }
}
