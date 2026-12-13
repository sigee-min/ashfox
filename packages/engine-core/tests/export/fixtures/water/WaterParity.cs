using System;
using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEngine;

public static class WaterParity
{
    [Serializable] class Sample
    {
        public string label;
        public float time;
        public float[] origin, wave, motion, position, normal;
    }

    [Serializable] class Data { public Sample[] samples; }

    static Vector3 Mirror(float[] a) => new Vector3(-a[0], a[1], a[2]);
    static List<Vector4> Stream(float[] a)
    {
        var v = new Vector4(a[0], a[1], a[2], a[3]);
        return new List<Vector4> { v, v, v };
    }

    static Material Import(string file)
    {
        AssetDatabase.ImportAsset(file, ImportAssetOptions.ForceSynchronousImport);
        var shader = AssetDatabase.LoadAssetAtPath<Shader>(file);
        if (!shader || !shader.isSupported || ShaderUtil.ShaderHasError(shader))
            throw new Exception("Shader import failed " + file);
        return new Material(shader);
    }

    static void Draw(Material material, Mesh mesh, Matrix4x4 root)
    {
        GL.Clear(true, true, Color.black);
        int pass = material.FindPass("AshfoxWater");
        if (pass < 0 || !material.SetPass(pass)) throw new Exception("Water pass unavailable");
        Graphics.DrawMeshNow(mesh, root);
        if (ShaderUtil.ShaderHasError(material.shader)) throw new Exception("Shader compilation failed");
    }

    static void Check(Sample s, Material probe, Texture2D pixel, Matrix4x4 root, Mesh mesh,
        bool control = false)
    {
        var local = root.inverse.MultiplyPoint3x4(Mirror(s.origin));
        mesh.vertices = new[] { local, local, local };
        mesh.SetUVs(3, Stream(s.wave));
        mesh.SetUVs(4, Stream(s.motion));
        probe.SetFloat("_AshfoxWaterTime", s.time);
        probe.SetVector("_ExpectedPosition", Mirror(s.position) + (control ? Vector3.right : Vector3.zero));
        probe.SetVector("_ExpectedNormal", Mirror(s.normal));
        Draw(probe, mesh, root);
        pixel.ReadPixels(new Rect(2, 2, 1, 1), 0, 0);
        var c = pixel.GetPixel(0, 0);
        bool red = c.r > 0.9f && c.g < 0.1f && c.b < 0.1f;
        bool green = c.g > 0.9f && c.r < 0.1f && c.b < 0.1f;
        if (control ? !red : !green)
            throw new Exception($"Water mismatch {s.label} at {s.time} s {c}");
    }

    public static void Run()
    {
        Directory.SetCurrentDirectory(Path.GetDirectoryName(Application.dataPath));
        ShaderUtil.allowAsyncCompilation = false;
        var original = Import("Assets/AshfoxWorldWater.shader");
        var probe = Import("Assets/Probe.shader");
        var rt = RenderTexture.GetTemporary(4, 4, 24);
        var previous = RenderTexture.active;
        RenderTexture.active = rt;
        var pixel = new Texture2D(1, 1);
        var mesh = new Mesh {
            vertices = new[] { Vector3.zero, Vector3.right, Vector3.forward },
            normals = new[] { Vector3.up, Vector3.up, Vector3.up },
            uv = new[] { new Vector2(-1,-1), new Vector2(3,-1), new Vector2(-1,3) },
            triangles = new[] { 0, 1, 2 }
        };
        try
        {
            Draw(original, mesh, Matrix4x4.identity);
            var samples = JsonUtility.FromJson<Data>(File.ReadAllText("vectors.json")).samples;
            if (samples.Length == 0) throw new Exception("Missing vectors");
            foreach (var angle in new[] { 90f, -37f })
            {
                var root = Matrix4x4.TRS(new Vector3(8, -3, 6), Quaternion.Euler(0, angle, 0),
                    new Vector3(2, 3, 4));
                Check(samples[0], probe, pixel, root, mesh, true);
                foreach (var sample in samples) Check(sample, probe, pixel, root, mesh);
            }
            File.WriteAllText("passed", "ok");
        }
        finally
        {
            RenderTexture.active = previous;
            RenderTexture.ReleaseTemporary(rt);
            foreach (var obj in new UnityEngine.Object[] { original, probe, pixel, mesh })
                UnityEngine.Object.DestroyImmediate(obj);
        }
    }
}
