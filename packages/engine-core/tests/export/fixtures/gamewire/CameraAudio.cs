using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using Ashfox.Runtime;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.RenderGraphModule;
using UnityEngine.Rendering.Universal;
using static Ashfox.Runtime.AmbienceMath;

internal static class CameraAudio
{
    private static double tolerance;
    private static void Near(double actual, double expected)
    {
        if (!(Math.Abs(actual - expected) <= tolerance))
            throw new Exception($"Expected {expected}, got {actual}");
    }

    private static double Number(this JsonElement v, string key) => v.GetProperty(key).GetDouble();
    private static Point Read(JsonElement v) => new Point(v[0].GetDouble(), v[1].GetDouble(), v[2].GetDouble());
    private static void CheckFilter(JsonElement v, Occlusion filter)
    {
        var expected = v.GetProperty("expected");
        Near(filter.gainDb, expected.Number("gainDb"));
        Near(filter.gain, expected.Number("gain"));
        Near(filter.lowPassHz, expected.Number("lowPassHz"));
    }

    internal static void Run(string manifest)
    {
        using var json = JsonDocument.Parse(File.ReadAllText("ambience.json"));
        var root = json.RootElement;
        tolerance = root.Number("tolerance");
        foreach (var v in root.GetProperty("distanceGain").EnumerateArray())
            Near(DistanceGain(v.Number("distanceM"), v.Number("innerRadiusM"), v.Number("outerRadiusM")), v.Number("expected"));
        foreach (var v in root.GetProperty("polylineProjection").EnumerateArray())
        {
            var expected = v.GetProperty("expected");
            var p = Project(Read(v.GetProperty("point")), v.GetProperty("points").EnumerateArray().Select(Read).ToArray());
            var delta = p.closest - Read(expected.GetProperty("closest"));
            Near(Math.Sqrt(delta.Dot(delta)), 0);
            Near(p.distance, expected.Number("distance"));
            Near(p.segmentIndex, expected.Number("segmentIndex"));
            Near(p.t, expected.Number("t"));
        }
        foreach (var v in root.GetProperty("outdoorBedOcclusion").EnumerateArray())
            CheckFilter(v, Bed(v.GetProperty("openness").ValueKind == JsonValueKind.Null ? null : v.Number("openness")));
        foreach (var v in root.GetProperty("crossEnclosureOcclusion").EnumerateArray())
        {
            var rooms = v.GetProperty("enclosures").EnumerateArray().Select(e => new Boundary(e.Number("openness"),
                e.GetProperty("adjacent").EnumerateArray().Select(i => i.GetInt32()).ToArray())).ToArray();
            CheckFilter(v, Cross((int)v.Number("listenerEnclosure"), (int)v.Number("emitterEnclosure"), rooms));
        }
        foreach (var v in root.GetProperty("crossfadeAlpha").EnumerateArray())
            Near(Crossfade(v.Number("dtSeconds"), v.Number("crossfadeSeconds")), v.Number("expected"));
        foreach (var v in root.GetProperty("voicePriority").EnumerateArray())
        {
            var input = v.GetProperty("input");
            Near(Priority(input.Number("effectiveGain"), input.Number("distanceM"), input.Number("outerRadiusM"),
                input.GetProperty("sameEnclosure").GetBoolean(), input.GetProperty("weatherCoupled").GetBoolean(),
                input.GetProperty("isBed").GetBoolean()), v.Number("expected"));
        }
        var doc = JsonNode.Parse(manifest);
        doc.AsObject().Remove("cameraSpawn");
        LateLens(doc.ToJsonString(), false);
        LateLens(doc.ToJsonString(), true);
        var fixture = JsonNode.Parse(File.ReadAllText("view.json"));
        doc["cameraSpawn"] = JsonNode.Parse(fixture["spawn"].ToJsonString());
        doc["ambience"] = JsonNode.Parse(fixture["ambience"].ToJsonString());
        Exercise(doc, fixture);
        IntervalShot(doc);
    }

    private static void IntervalShot(JsonNode doc)
    {
        doc["ambience"]["presets"]["river_flow"]["layers"][0]["intervalS"] = new JsonArray(1, 2);
        var runtime = new GameObject("interval").AddComponent<AshfoxRuntime>();
        runtime.RegisterAudioClip("sound", new AudioClip());
        using (var world = runtime.LoadWorldFromJson(doc.ToJsonString()))
        {
            world.UpdateAmbience(0, Vector3.zero);
            var shot = runtime.GetComponentsInChildren<AudioSource>().Single(s =>
                s.isPlaying && !s.loop && s.transform.position.x == -2);
            var occlusion = Cross(0, -1, new[] { new Boundary(0, Array.Empty<int>()) });
            Near(shot.volume, DistanceGain(2, 1, 20) * occlusion.gain);
        }
        runtime.Dispose();
    }

    private static void LateLens(string manifest, bool applyGlb)
    {
        var runtime = new GameObject("late lens").AddComponent<AshfoxRuntime>();
        var camera = new GameObject("eye").AddComponent<Camera>();
        Camera.allCameras = new[] { camera };
        float original = camera.fieldOfView;
        using (var world = runtime.LoadWorldFromJson(manifest))
        {
            world.SetQuality("high");
            runtime.Update(1, camera);
            if (!world.HasVolume || world.HasLens || AshfoxWorldHandle.VolumeWorlds[camera] != world)
                throw new Exception("expected a registered volume-only view");
            var subject = new GameObject("subject").transform;
            subject.position = new Vector3(-1, 0, 2);
            var glb = File.ReadAllBytes("camera.glb");
            if (applyGlb) world.ApplyGlbCamera(glb, subject);
            else world.SetCamera(ResolvedCamera.FromGlb(glb), subject);
            // URP can record both lens passes before the next runtime update.
            Graph(world, camera, subject);
        }
        Near(RTHandles.live, 0);
        Near(camera.fieldOfView, original);
        runtime.Dispose();
    }

    private static void Graph(AshfoxWorldHandle world, Camera camera, Transform subject)
    {
        var feature = new AshfoxVolumeFeature();
        feature.Create();
        var frame = new ContextContainer();
        var data = frame.Get<UniversalCameraData>();
        data.camera = camera;
        data.cameraTargetDescriptor = new RenderTextureDescriptor {width=1279,height=719};
        var resources = frame.Get<UniversalResourceData>();
        resources.cameraDepthTexture = new TextureHandle {texture = new Texture()};
        var inputs = new RenderingData { cameraData = data };
        for (int i = 0; i < 4; i++)
        {
            if (i == 1) subject.position = new Vector3(0.5f, 0.5f, 2);
            if (i == 3) world.SetQuality("mobile");
            resources.cameraColor = new TextureHandle {texture = new Texture()};
            var renderer = new ScriptableRenderer();
            feature.AddRenderPasses(renderer, ref inputs);
            Blitter.stages.Clear();
            foreach (var pass in renderer.queue)
                if (pass.renderPassEvent == RenderPassEvent.BeforeRenderingPostProcessing)
                    pass.RecordRenderGraph(new RenderGraph(), frame);
            int[] expected = i == 0 ? new[] {1,2,3,4,5,6} :
                i < 3 ? new[] {0,1,2,3,4,5,6} : new[] {4,5,6};
            if (!Blitter.stages.Select(s => s.stage).SequenceEqual(expected))
                throw new Exception("camera stage order: " + string.Join(",", Blitter.stages));
            Near(Blitter.stages.Single(s => s.stage == 5).history, i == 1 || i == 2 ? 1 : 0);
            if (i == 1 || i == 2) Near(Blitter.stages.Single(s => s.stage == 0).history, i - 1);
            Near(resources.cameraColor.texture.width, 1279);
            Near(resources.cameraColor.texture.height, 719);
            Near(RTHandles.live, i == 0 ? 1 : i == 1 ? 3 : 4);
        }
    }

    private static void Exercise(JsonNode doc, JsonNode fixture)
    {
        var runtime = new GameObject("view").AddComponent<AshfoxRuntime>();
        var camera = new GameObject("eye").AddComponent<Camera>();
        Camera.allCameras = new[] { camera };
        runtime.RegisterAudioClip("sound", new AudioClip());
        float original = camera.fieldOfView;
        using (var world = runtime.LoadWorldFromJson(doc.ToJsonString()))
        {
            var group = new UnityEngine.Audio.AudioMixerGroup();
            world.ConfigureAmbienceMixer(group);
            world.UpdateAmbience(0, Vector3.zero);
            foreach (var layer in runtime.GetComponentsInChildren<AudioSource>().Where(s => s.isPlaying))
                Near(layer.volume, 0);
            runtime.Update(1, camera);
            Near(camera.fieldOfView, world.Manifest.cameraSpawn.camera.fov);
            if (group.audioMixer.active != "stone_hall") throw new Exception("listener room");
            var voices = runtime.GetComponentsInChildren<AudioSource>().Where(s => s.isPlaying).ToArray();
            if (voices.Length != 2) throw new Exception("active layers " + voices.Length);
            Near(voices.Min(v => v.transform.position.x), -4);
            Near(voices.Max(v => v.transform.position.x), -2);
            foreach (var voice in voices)
                Near(voice.GetComponent<AudioLowPassFilter>().cutoffFrequency, crossEnclosureLpfHz);
            camera.transform.position = new Vector3(-5, 0, 0);
            runtime.Update(1, camera);
            if (group.audioMixer.active != "outdoor") throw new Exception("listener exit");
            var subject = new GameObject("subject").transform;
            subject.position = new Vector3(-1, 0, 2);
            world.ApplyGlbCamera(File.ReadAllBytes("camera.glb"), subject);
            runtime.Update(1, camera);
            Near(camera.fieldOfView, fixture["fov"].GetValue<double>());
            try { world.SetCamera(ResolvedCamera.Parse("{}")); throw new Exception("open camera"); }
            catch (FormatException) {}
            Graph(world, camera, subject);
            world.SetQuality("mobile");
            if (world.HasDof) throw new Exception("mobile blur");
        }
        Near(RTHandles.live, 0);
        Near(camera.fieldOfView, original);
        var pooled = runtime.RentAudioSource();
        if (pooled.outputAudioMixerGroup != null || pooled.GetComponent<AudioLowPassFilter>().enabled ||
            pooled.clip != null || pooled.volume != 1) throw new Exception("pool state leak");
        runtime.ReturnAudioSource(pooled);
        runtime.Dispose();
    }
}
