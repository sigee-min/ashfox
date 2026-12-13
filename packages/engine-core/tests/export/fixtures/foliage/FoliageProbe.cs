using System;
using System.IO;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEditor.SceneManagement;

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
        CheckShadows();
    }

    static void CheckShadows()
    {
        EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var shader = AssetDatabase.LoadAssetAtPath<Shader>("Assets/AshfoxWorldFoliageMask.shader");
        if (!shader || !shader.isSupported || ShaderUtil.ShaderHasError(shader))
            throw new Exception("Generated foliage shader unavailable");
        var material = new Material(shader) {
            mainTexture = AssetDatabase.LoadAssetAtPath<Texture2D>("Assets/flora.png")
        };
        QualitySettings.shadows = ShadowQuality.All;
        QualitySettings.shadowDistance = 30;
        QualitySettings.pixelLightCount = 1;
        var sun = new GameObject("Sun").AddComponent<Light>();
        sun.type = LightType.Directional;
        sun.shadows = LightShadows.Hard;
        sun.transform.rotation = Quaternion.LookRotation(new Vector3(0, -1, 1));
        RenderSettings.sun = sun;
        Shader.SetGlobalVector("_AshfoxSunDir", -sun.transform.forward);
        foreach (float x in new[] { -1f, 1f })
        {
            var card = GameObject.CreatePrimitive(PrimitiveType.Quad);
            card.transform.position = Vector3.right * x;
            card.transform.localScale = Vector3.one * 2;
            var renderer = card.GetComponent<Renderer>();
            renderer.sharedMaterial = material;
            renderer.shadowCastingMode = ShadowCastingMode.Off;
            renderer.receiveShadows = true;
        }
        var blocker = GameObject.CreatePrimitive(PrimitiveType.Cube);
        blocker.transform.position = new Vector3(-1, 2.5f, -2.5f);
        blocker.transform.localScale = new Vector3(2.2f, 2.2f, 0.2f);
        var camera = new GameObject("Camera").AddComponent<Camera>();
        camera.transform.position = Vector3.back * 6;
        camera.renderingPath = RenderingPath.Forward;
        camera.orthographic = true;
        camera.orthographicSize = 1;
        camera.clearFlags = CameraClearFlags.SolidColor;
        camera.backgroundColor = Color.black;
        var shadow = Measure(camera);
        blocker.SetActive(false);
        var control = Measure(camera);
        if (ShaderUtil.ShaderHasError(shader) || control.x <= 0 ||
            Mathf.Abs(control.x - control.y) > control.y * 0.01f ||
            shadow.x <= 0 || shadow.x >= shadow.y * 0.9f || shadow.y < control.y * 0.95f)
            throw new Exception($"Shadow reception failed: shadow {shadow}, control {control}");
    }

    static Vector2 Measure(Camera camera)
    {
        var previous = RenderTexture.active;
        var target = RenderTexture.GetTemporary(512, 256, 24);
        var image = new Texture2D(512, 256, TextureFormat.RGBA32, false);
        try
        {
            camera.targetTexture = target;
            camera.Render();
            RenderTexture.active = target;
            image.ReadPixels(new Rect(0, 0, 512, 256), 0, 0);
            var pixels = image.GetPixels32();
            var energy = Vector2.zero;
            for (int i = 0; i < pixels.Length; i++)
                energy[(i / 256) % 2] += pixels[i].r + pixels[i].g + pixels[i].b;
            return energy;
        }
        finally
        {
            RenderTexture.active = previous;
            camera.targetTexture = null;
            RenderTexture.ReleaseTemporary(target);
            UnityEngine.Object.DestroyImmediate(image);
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
