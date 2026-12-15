using System;
using System.IO;
using System.Linq;
using System.Text.Json.Nodes;
using Ashfox.Runtime;
using UnityEngine;

internal static class Ambient
{
    private static void CheckPopulation()
    {
        var life = JsonUtility.FromJson<AshfoxWorldLife>(File.ReadAllText("population.json"));
        var models = AshfoxLifeModel.Load(life, ".");
        if (models.Count != 5 || models["wagon"].Bat != null || !models["elk"].Clips.ContainsKey("browse")
            || !models["miner"].Clips.ContainsKey("work"))
            throw new Exception("Resolved population sidecars");
        foreach (var id in new[] { "swift", "tern" })
            if (!models[id].Clips.ContainsKey("glide") || !models[id].Clips.ContainsKey("flap"))
                throw new Exception("Missing flight clips for " + id);
        foreach (var invalid in new[] {
            "{\"residentModels\":[],\"flocks\":[{}]}",
            "{\"residentModels\":[],\"flocks\":[{\"model\":\"../bad\"}]}",
            "{\"residentModels\":[],\"flocks\":[{\"model\":\"elk\"}],\"animals\":[{\"species\":\"elk\",\"feed\":\"browse\",\"scale\":1.5}]}",
            "{\"residentModels\":[null]}",
            "{\"archetypes\":[\"miner\"]}",
            "{\"residentModels\":[],\"animals\":[{\"species\":\"elk\"}]}",
            "{\"residentModels\":[],\"vehicles\":[{\"kind\":\"utility\"}]}"
        })
        {
            try { AshfoxLifeModel.Load(JsonUtility.FromJson<AshfoxWorldLife>(invalid), "."); }
            catch (InvalidDataException) { continue; }
            throw new Exception("Accepted retired life record");
        }
    }

    internal static void Run(string manifest)
    {
        CheckPopulation();
        int baseline = GraphicsBuffer.live;
        var doc = JsonNode.Parse(manifest);
        var state = doc["worldState"];
        var runtime = new GameObject("ambient").AddComponent<AshfoxRuntime>();
        state.AsObject().Remove("life");
        using (var empty = runtime.LoadWorldFromJson(doc.ToJsonString()))
            if (empty.Manifest.worldState.life != null || empty.LifeModels.Count != 0)
                throw new Exception("Expected absent world life");
        var life = JsonNode.Parse(File.ReadAllText("ambient.json"));
        state["life"] = life;
        state["weatherPresets"] = JsonNode.Parse("[{\"preset\":\"rain\",\"precipKind\":\"rain\",\"precipPreset\":\"rain\",\"precipIntensity\":1}," +
            "{\"preset\":\"snowstorm\",\"precipKind\":\"snow\",\"precipPreset\":\"snow\",\"precipIntensity\":1}]");
        var row = life["ambientEmitters"][0].AsObject();
        row["invalid"] = 1;
        if (AshfoxWorldWire.ManifestError(doc.ToJsonString()) == null) throw new Exception("open emitter");
        row.Remove("invalid");
        var camera = new GameObject("probe").AddComponent<Camera>();
        var far = new GameObject("remote").AddComponent<Camera>();
        far.transform.position = Vector3.right * 500;
        Camera.allCameras = new[] { camera, far };
        using (var world = runtime.LoadWorldFromJson(doc.ToJsonString()))
        {
            foreach (var name in new[] { "mobile", "balanced", "high", "ultra", "mobile" })
            {
                world.SetQuality(name);
                var tier = AshfoxSdkTuning.Quality(name);
                foreach (var weather in new[] { "rain", "snowstorm" })
                {
                    world.SetWeather(weather);
                    Graphics.particles.Clear();
                    runtime.Update(120f, camera);
                    if (GraphicsBuffer.live != baseline + 3) throw new Exception("expected one source and two view buffers");
                    var stats = world.GetAmbientStats(camera);
                    var draws = Graphics.particles.Where(d => d.camera == camera).ToArray();
                    if (stats.particles != tier.ambientParticlesMax || draws.Sum(d => d.count) != stats.particles ||
                        stats.draws != draws.Length || stats.draws > tier.ambientDrawCallsMax ||
                        draws.Select(d => (d.shape,d.blend)).Distinct().Count() != stats.draws ||
                        stats.weather != tier.weatherParticlesMax || world.GetAmbientStats(far).particles != stats.weather ||
                        (stats.splashes > 0) != (tier.weatherSplashes && weather == "rain"))
                        throw new Exception("ambient cap or submission mismatch " + name + " " + weather);
                }
            }
        }
        var box = JsonNode.Parse("{\"shape\":\"box\",\"preset\":\"firefly\",\"min\":[0,0,0],\"max\":[1,1,1],\"rateScale\":1,\"stageMask\":15}");
        life["ambientEmitters"] = new JsonArray(box);
        int? expected = null;
        foreach (var seed in new[] { "garden", "weather_garden_firefly" })
        {
            box["seed"] = seed;
            using var world = runtime.LoadWorldFromJson(doc.ToJsonString());
            runtime.Update(120f, camera);
            var stats = world.GetAmbientStats(camera);
            int count = stats.particles - stats.weather;
            expected ??= count;
            if (count <= 0 || count != expected) throw new Exception("Ambient count changed with seed");
        }
        if (GraphicsBuffer.live != baseline || AshfoxWorldHandle.VolumeWorlds.ContainsKey(camera))
            throw new Exception("ambient resource leak");
    }
}
