using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
using Ashfox.Runtime;
using GLTFast;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEditor.SceneManagement;

public static class FoliageProbe
{
    static readonly string World = Path.GetFullPath(Path.Combine(Application.dataPath, "../.world"));

    public static async void Check()
    {
        try
        {
            await Import();
            File.WriteAllText(Path.Combine(World, "passed"), "ok");
            EditorApplication.Exit(0);
        }
        catch (Exception error)
        {
            Debug.LogException(error);
            EditorApplication.Exit(1);
        }
    }

    static async Task Import()
    {
        EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        var runtime = new GameObject("Runtime").AddComponent<AshfoxRuntime>();
        var world = runtime.LoadWorldFromJson(File.ReadAllText(Path.Combine(World, "foliage.world.json")), World);
        string path = Path.Combine(World, "chunks/c_0_0");
        byte[] bytes = File.ReadAllBytes(path + ".glb");
        var chunk = new GameObject("Chunk");
        using var importer = new GltfImport();
        var settings = new ImportSettings { GenerateMipMaps = true, TexturesReadable = true };
        if (!await importer.LoadGltfBinary(bytes, new Uri(path + ".glb"), settings) ||
            !await importer.InstantiateMainSceneAsync(chunk.transform))
            throw new Exception("glTFast failed to import foliage chunk");
        var inputs = ImportedSurfaces(chunk);
        world.RegisterChunk(0, 0, chunk, File.ReadAllBytes(path + ".nav.bin"),
            File.ReadAllBytes(path + ".height.bin"), glb: bytes);
        Renderer ground = null, leaf = null;
        foreach (var (renderer, slot, texture, isGround) in inputs)
        {
            var bound = renderer.sharedMaterials[slot];
            CheckBinding(renderer, bound, texture, isGround);
            if (isGround) ground = renderer;
            else leaf = renderer;
        }
        if (!ground || !leaf) throw new Exception("Missing registered ground or leaf renderer");
        chunk.SetActive(false);
        CheckShadows(ground);
    }

    static List<(Renderer, int, Texture, bool)> ImportedSurfaces(GameObject chunk)
    {
        var inputs = new List<(Renderer, int, Texture, bool)>();
        foreach (var renderer in chunk.GetComponentsInChildren<Renderer>(true))
        {
            var materials = renderer.sharedMaterials;
            for (int slot = 0; slot < materials.Length; slot++)
            {
                var mat = materials[slot];
                if (!mat) continue;
                string name = mat.name.Replace(" (Instance)", "");
                if (name != "world_flora_mask" && name != "world_leaf_block") continue;
                var texture = mat.HasProperty("baseColorTexture") ? mat.GetTexture("baseColorTexture") : mat.mainTexture;
                inputs.Add((renderer, slot, texture, name == "world_flora_mask"));
            }
        }
        return inputs;
    }

    static void CheckBinding(Renderer renderer, Material mat, Texture imported, bool ground)
    {
        string shader = ground ? "Ashfox/WorldFoliageMask" : "Ashfox/WorldLeafBlock";
        if (mat.shader.name != shader || !mat.shader.isSupported || ShaderUtil.ShaderHasError(mat.shader) ||
            mat.GetFloat("_Cutoff") != 0.5f || (!ground && mat.GetFloat("_IsOpaque") != 0) ||
            renderer.shadowCastingMode != ShadowCastingMode.Off || !renderer.receiveShadows)
            throw new Exception("Wrong foliage binding for " + mat.name);
        var texture = mat.GetTexture("_MainTex") as Texture2D;
        byte[] raw = File.ReadAllBytes(Path.Combine(World, ground ? "flora.rgba" : "leaf.rgba"));
        if (!texture || texture != imported || texture.mipmapCount < 5 || texture.width != texture.height ||
            texture.width * texture.height * 4 != raw.Length)
            throw new Exception("Missing or incorrect mip chain for " + mat.name);
        for (int level = 0; level <= 4; level++)
            CheckLevel(texture, raw, level);
    }

    static void CheckShadows(Renderer source)
    {
        var material = source.sharedMaterial;
        var shader = material.shader;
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
            renderer.shadowCastingMode = source.shadowCastingMode;
            renderer.receiveShadows = source.receiveShadows;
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
