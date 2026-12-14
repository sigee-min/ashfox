using System;
using System.Linq;
using System.Reflection;
using Ashfox.Runtime;
using UnityEngine;
using UnityEngine.Rendering;

internal static class Points
{
    static void Check(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
    }

    static AshfoxWorldHandle World(params float[] positions)
    {
        var manifest = new AshfoxWorldManifest { size = 32, chunkSize = 16, chunksPerAxis = 2 };
        manifest.worldState.subterraneanLights = positions.Select(x => new AshfoxWorldNightLight {
            fixture = "street_lamp", position = new[] { x, 0f, 0f }, shadow = true, color = "#ffffff"
        }).ToArray();
        var world = new AshfoxWorldHandle(manifest, "", null, null);
        world.SetQuality("high");
        return world;
    }

    static Material Receiver(AshfoxWorldHandle world, Material imported)
    {
        var go = new GameObject("receiver");
        var renderer = go.AddComponent<MeshRenderer>();
        renderer.sharedMaterial = imported;
        world.RegisterChunk(0, 0, go);
        return renderer.sharedMaterial;
    }

    static void Warm(AshfoxWorldHandle world)
    {
        for (int i = 0; i < 12; i++) world.UpdatePoints(Vector3.zero);
    }

    static void StationaryPose()
    {
        using var world = World(-2, 2);
        var actor = new GameObject("actor").AddComponent<SkinnedMeshRenderer>();
        actor.shadowCastingMode = ShadowCastingMode.On;
        actor.sharedMesh = new Mesh { subMeshCount = 1 };
        actor.sharedMaterial = new Material(Shader.Find("Opaque"));
        var bone = new GameObject("arm").transform;
        bone.SetParent(actor.transform, false);
        actor.bones = new[] { actor.transform, bone };
        world.TrackCaster(actor, true);
        Warm(world);

        var bounds = actor.bounds;
        var root = actor.localToWorldMatrix;
        int before = Graphics.submissions;
        world.UpdatePoints(Vector3.zero);
        Check(Graphics.submissions == before, "resting skeleton reuses baked faces");
        bone.localPosition = new Vector3(0, .25f, 0);
        Check(actor.bounds.Equals(bounds) && actor.localToWorldMatrix.Equals(root), "only the bone moved");
        CommandBuffer.draws.Clear();
        world.UpdatePoints(Vector3.zero);
        Check(Graphics.submissions == before + 2 && CommandBuffer.draws.Count == 2,
            "pose change redraws one affected face per cube");
        world.UpdatePoints(Vector3.zero);
        Check(Graphics.submissions == before + 2, "unchanged pose reuses refreshed faces");
    }

    static void RanksAndDespawn()
    {
        using var world = World(-2, 2);
        var actor = new GameObject("actor").AddComponent<SkinnedMeshRenderer>();
        actor.shadowCastingMode = ShadowCastingMode.On;
        var cutout = new Material(Shader.Find("Ashfox/WorldLeafBlock"));
        cutout.SetFloat("_Cutoff", .6f);
        actor.sharedMesh = new Mesh { subMeshCount = 2 };
        actor.sharedMaterials = new[] { new Material(Shader.Find("Opaque")), cutout };
        world.TrackCaster(actor, true);
        CommandBuffer.draws.Clear();
        int before = Graphics.submissions;
        Warm(world);
        Check(Graphics.submissions == before + 12, "two complete cubes");
        Check(CommandBuffer.draws.Contains((cutout,1,2)), "point depth uses cutout submesh material and named pass");
        Check(CommandBuffer.draws.Any(d=>d.sub==0 && d.material.shader.name=="Hidden/Ashfox/PointDepth"), "opaque fallback");
        var lights = world.Root.GetComponentsInChildren<Light>();
        var positions = lights.Select(l=>l.transform.position).ToArray();
        float gain = lights[0].intensity;
        Check(gain > 0 && lights.Length == 2, "both lights warmed");
        for (int i = 0; i < 16; i++)
        {
            world.UpdatePoints(new Vector3(i%2 == 0 ? .1f : -.1f,0,0));
            Check(lights.Select(l=>l.transform.position).SequenceEqual(positions), "retained fixture moved slots");
            Check(Graphics.submissions == before + 12 && lights.All(l=>l.intensity == gain), "rank reset shadow");
        }
        UnityEngine.Object.Destroy(actor.gameObject);
        world.UpdatePoints(Vector3.zero);
        Check(Graphics.submissions == before + 14, "despawn invalidates previous face in each cube");
        CheckEmpty(world);
        world.Manifest.worldState.subterraneanLights[0].shadow = false;
        world.UpdatePoints(Vector3.zero);
        Check(Graphics.submissions == before + 14 && lights[1].intensity == gain, "retained sparse slot");
    }

    static void CheckEmpty(AshfoxWorldHandle world)
    {
        var field = typeof(AshfoxWorldHandle).GetField("_casters", BindingFlags.NonPublic | BindingFlags.Instance);
        Check(((System.Collections.IDictionary)field.GetValue(world)).Count == 0, "retained unloaded casters");
    }

    static void Unload()
    {
        using var world = World();
        foreach (string quality in new[] { "high", "mobile" })
        {
            world.SetQuality(quality);
            for (int i = 0; i < 20; i++)
            {
                var chunk = new GameObject("chunk");
                chunk.AddComponent<MeshRenderer>();
                world.RegisterChunk(0,0,chunk);
                world.UpdatePoints(Vector3.zero);
                Check(world.UnloadChunk(0,0), "unload chunk");
                world.UpdatePoints(Vector3.zero);
                CheckEmpty(world);
            }
        }
    }

    static void Isolation(bool reverse)
    {
        using var a = World(2);
        using var b = World(6);
        var imported = new Material(Shader.Find("Ashfox/WorldTerrainArray")) { name = "terrain" };
        var first = Receiver(a, imported);
        var second = Receiver(b, imported);
        Warm(reverse ? b : a);
        Warm(reverse ? a : b);
        var atlas = first.GetTexture("_AshfoxFaces");
        Check(first != second && atlas != null && second.GetTexture("_AshfoxFaces") != atlas, "atlas ownership");
        Check(first.GetVectorArray("_AshfoxPoint")[0].x == -2 && second.GetVectorArray("_AshfoxPoint")[0].x == -6, "world sources");
        b.SetQuality("mobile");
        if (reverse) a.UpdatePoints(Vector3.zero);
        b.UpdatePoints(Vector3.zero);
        if (!reverse) a.UpdatePoints(Vector3.zero);
        Check(second.GetFloat("_AshfoxCubeCount") == 0 && first.GetFloat("_AshfoxCubeCount") == 1, "zero budget isolation");
        b.Dispose();
        Check(first.GetTexture("_AshfoxFaces") == atlas && first.GetFloat("_AshfoxCubeCount") == 1, "dispose isolation");
        Check(imported.GetTexture("_AshfoxFaces") == null, "borrowed material untouched");
    }

    internal static void Verify()
    {
        StationaryPose();
        RanksAndDespawn();
        Unload();
        Isolation(false);
        Isolation(true);
    }
}
