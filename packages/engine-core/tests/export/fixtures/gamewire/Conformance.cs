// Pure .NET wire-conformance harness executing shipped Ashfox C# runtime code directly
// against the same unchanged compiled fixture bytes under raw/ (matching Godot FileAccess).
// Contains zero Unity runtime simulation; canonical Godot GLB mesh import is tracked in #2609.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Ashfox.Runtime;
using UnityEngine;

internal static class Program
{
    static void Check(bool ok, string message)
    {
        if (!ok) throw new Exception(message);
    }

    static bool Near(double a, double b, double eps = 1e-4) => Math.Abs(a - b) <= eps;

    static void ExpectThrows<TException>(Action action, string message) where TException : Exception
    {
        try { action(); }
        catch (TException) { return; }
        throw new Exception(message);
    }

    static Vector3 Vec3(JsonElement e) => new(e[0].GetSingle(), e[1].GetSingle(), e[2].GetSingle());

    static AmbienceMath.Point Point3(JsonElement e) =>
        new(e[0].GetDouble(), e[1].GetDouble(), e[2].GetDouble());

    static string FormatDouble(double v) => v.ToString("G9", CultureInfo.InvariantCulture);

    static string Sha256Hex(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    static (string chunkSha256, string cameraSha256) VerifyRawGlbs(JsonElement wetRoot)
    {
        var raw = wetRoot.GetProperty("rawGlb");
        byte[] chunk = File.ReadAllBytes("raw/chunk.glb");
        byte[] camera = File.ReadAllBytes("raw/camera.glb");
        string chunkSha = Sha256Hex(chunk);
        string cameraSha = Sha256Hex(camera);
        Check(chunk.Length == raw.GetProperty("chunkBytes").GetInt32()
            && chunkSha == raw.GetProperty("chunkSha256").GetString(),
            "raw/chunk.glb byte identity mismatch");
        Check(camera.Length == raw.GetProperty("cameraBytes").GetInt32()
            && cameraSha == raw.GetProperty("cameraSha256").GetString(),
            "raw/camera.glb byte identity mismatch");
        Check(chunk.Length >= 20 && BitConverter.ToUInt32(chunk, 0) == 0x46546C67u
            && BitConverter.ToUInt32(chunk, 16) == 0x4E4F534Au,
            "raw/chunk.glb must be a valid GLB container");
        int jsonLen = checked((int)BitConverter.ToUInt32(chunk, 12));
        using var doc = JsonDocument.Parse(Encoding.UTF8.GetString(chunk, 20, jsonLen));
        var req = doc.RootElement.GetProperty("extensionsRequired").EnumerateArray()
            .Select(e => e.GetString()).ToHashSet();
        Check(req.Contains("KHR_mesh_quantization") && req.Contains("EXT_meshopt_compression"),
            "unchanged raw/chunk.glb must retain required glTF extensions");
        return (chunkSha, cameraSha);
    }

    static string RunPoints()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText("points.json"));
        var root = doc.RootElement;
        var digest = new StringBuilder();
        var lightPos = Vec3(root.GetProperty("light").GetProperty("position"));
        float lightRadius = root.GetProperty("light").GetProperty("radius").GetSingle();
        foreach (var item in root.GetProperty("intersections").EnumerateArray())
        {
            var min = Vec3(item.GetProperty("min"));
            var max = Vec3(item.GetProperty("max"));
            int expected = item.GetProperty("mask").GetInt32();
            int actual = AshfoxWorldHandle.PointSchedule.Mask(lightPos, lightRadius, min, max);
            Check(actual == expected, $"PointSchedule.Mask mismatch: {actual} != {expected}");
            digest.Append(actual).Append(',');
        }

        var init = root.GetProperty("initialActivation");
        var sched = new AshfoxWorldHandle.PointSchedule();
        int budget = init.GetProperty("budget").GetInt32();
        var lightIds = init.GetProperty("lights").EnumerateArray().Select(e => e.GetInt32()).ToArray();
        foreach (int id in lightIds)
            sched.Activate(id, lightPos, lightRadius, 0);
        int lastFrame = 0;
        foreach (var expectedFrame in init.GetProperty("frames").EnumerateArray())
        {
            int frame = expectedFrame.GetProperty("frame").GetInt32();
            lastFrame = frame;
            var jobs = sched.Plan(frame, budget);
            var expectedJobs = expectedFrame.GetProperty("jobs").EnumerateArray().ToArray();
            Check(jobs.Count == expectedJobs.Length, $"PointSchedule frame {frame} count mismatch");
            for (int i = 0; i < jobs.Count; i++)
            {
                int expLight = expectedJobs[i][0].GetInt32();
                int expFace = expectedJobs[i][1].GetInt32();
                Check(jobs[i].light == expLight && jobs[i].face == expFace,
                    $"PointSchedule frame {frame} job {i} mismatch");
                Check(jobs[i].activating && jobs[i].staticDirty,
                    $"PointSchedule frame {frame} initial job must be activating+staticDirty");
                sched.Complete(jobs[i], frame);
                digest.Append(jobs[i].light).Append(':').Append(jobs[i].face).Append(';');
            }
            var expectedFades = expectedFrame.GetProperty("fade").EnumerateArray().ToArray();
            for (int i = 0; i < lightIds.Length; i++)
            {
                double fade = sched.Fade(lightIds[i], frame);
                Check(Near(fade, expectedFades[i].GetDouble(), 1e-5),
                    $"PointSchedule frame {frame} fade[{i}]={fade}");
            }
        }
        int nextFrame = lastFrame + 1;
        Check(sched.Plan(nextFrame, budget).Count == 0, "drained schedule must emit zero jobs");

        // Dynamic invalidation on light 3 (+X face) and starvation prevention against a newly activated cube.
        sched.Invalidate(new Bounds(new Vector3(2f, 0f, 0f), Vector3.one), nextFrame, false);
        sched.Activate(9, new Vector3(50f, 0f, 0f), 10f, nextFrame);
        bool sawStarvedDynamic = false;
        for (int step = 0; step < AshfoxSdkTuning.MaxAge + 2; step++)
        {
            var jobs = sched.Plan(nextFrame + step, 2);
            foreach (var job in jobs)
            {
                if (job.light == lightIds[0] && !job.staticDirty) sawStarvedDynamic = true;
                sched.Complete(job, nextFrame + step);
                digest.Append(job.light).Append('/').Append(job.face).Append(job.staticDirty ? 'S' : 'D').Append(',');
            }
        }
        Check(sawStarvedDynamic, "PointSchedule must schedule dynamic invalidation within MaxAge");
        sched.Deactivate(9);
        Check(sched.Fade(9, nextFrame + 10) == 0f, "deactivated light fade must be 0");
        return digest.ToString();
    }

    static string RunWetAndMeshopt(JsonElement wetRoot)
    {
        var manifestJson = wetRoot.GetProperty("manifest").GetRawText();
        Check(AshfoxWorldWire.ManifestError(manifestJson) == null, "valid wet fixture manifest rejected");
        var manifest = JsonUtility.FromJson<AshfoxWorldManifest>(manifestJson);
        Check(manifest != null && manifest.chunks.Length > 0, "manifest chunks deserialized");

        var grids = new Dictionary<(int cx, int cz), AshfoxShelterGrid>();
        foreach (var chunk in manifest.chunks)
        {
            var grid = AshfoxWetBinding.Build(
                chunk.boxColliders.Select(c => (c.min, c.max, c.kind)));
            if (grid != null) grids[(chunk.cx, chunk.cz)] = grid;
        }
        Check(grids.Count > 0, "shelter grids built from compiled box colliders");
        Check(AshfoxWetBinding.Build(null) == null, "null colliders return null grid");

        float half = manifest.size * 0.5f;
        AshfoxShelterGrid GridAt(float wx, float wz)
        {
            int cx = (int)Math.Floor((wx + half) / manifest.chunkSize);
            int cz = (int)Math.Floor((wz + half) / manifest.chunkSize);
            return grids.TryGetValue((cx, cz), out var g) ? g : null;
        }
        float QueryExposure(float wx, float wy, float wz) =>
            AshfoxWetBinding.RoofExposure(GridAt(wx, wz), wx, wy, wz, GridAt);

        var digest = new StringBuilder();
        foreach (var sample in wetRoot.GetProperty("golden").EnumerateArray())
        {
            float x = sample.GetProperty("x").GetSingle();
            float y = sample.GetProperty("y").GetSingle();
            float z = sample.GetProperty("z").GetSingle();
            float expected = sample.GetProperty("exposure").GetSingle();
            float actual = QueryExposure(x, y, z);
            Check(Near(actual, expected, 1e-5), $"RoofExposure({x},{y},{z})={actual} != {expected}");
            digest.Append(FormatDouble(actual)).Append(',');
        }
        foreach (var sample in wetRoot.GetProperty("scatterGolden").EnumerateArray())
        {
            float x = sample.GetProperty("x").GetSingle();
            float y = sample.GetProperty("y").GetSingle();
            float z = sample.GetProperty("z").GetSingle();
            float expected = sample.GetProperty("exposure").GetSingle();
            float actual = QueryExposure(x, y + AshfoxSdkTuning.ScatterWetProbeY, z);
            Check(Near(actual, expected, 1e-5), $"Scatter roof exposure({x},{y},{z})={actual} != {expected}");
            digest.Append(FormatDouble(actual)).Append(',');
        }
        Check(Near(AshfoxWetBinding.EntityExposure(0f, 1f, 8f, QueryExposure), QueryExposure(0f, 1.9f, 8f), 1e-5),
            "EntityExposure offsets Y by +0.9m");
        Check(AshfoxWetBinding.EntityExposure(0f, 0f, 0f, (_, _, _) => 2.5f) == 1f, "EntityExposure clamps high");
        Check(AshfoxWetBinding.EntityExposure(0f, 0f, 0f, (_, _, _) => -0.5f) == 0f, "EntityExposure clamps low");

        var merged = AshfoxWetBinding.MergeExposureParts(
            new[] { (2, new[] { 0f, 1f }), (2, (float[])null) }, 4);
        Check(merged != null && merged.SequenceEqual(new[] { 0f, 1f, -1f, -1f }), "MergeExposureParts mixed");
        Check(AshfoxWetBinding.MergeExposureParts(new[] { (2, (float[])null) }, 2) == null, "MergeExposureParts all null");
        Check(AshfoxWetBinding.MergeExposureParts(new[] { (2, new[] { 0f }) }, 2) == null, "MergeExposureParts length mismatch");
        Check(AshfoxWetBinding.MergeExposureParts(new[] { (-1, new[] { 0f }) }, 1) == null, "MergeExposureParts negative count");
        Check(AshfoxWetBinding.MergeExposureParts(new[] { (3, new[] { 0f, 0f, 0f }) }, 2) == null, "MergeExposureParts overflow");

        var owned = new AshfoxOwnedVariants<string>();
        Check(AshfoxWetBinding.BindChunkMaterial("shared", false, true, () => "clone", owned) == "shared", "no exposure keeps borrowed");
        Check(AshfoxWetBinding.BindChunkMaterial("shared", true, false, () => "clone", owned) == "shared", "unsupported shader keeps borrowed");
        string bound = AshfoxWetBinding.BindChunkMaterial("shared", true, true, () => "clone", owned);
        Check(bound == "clone" && owned.Contains("clone"), "supported exposure tracks owned clone");
        var released = new List<string>();
        owned.Release(released.Add);
        Check(released.SequenceEqual(new[] { "clone" }) && !owned.Contains("clone"), "owned release destroys tracked items");

        float[] transitions = AshfoxWorldBatch.ComputeLodScreenHeights(3, new[] { 0f, 40f, 120f }, 16f);
        Check(transitions.Length == 3 && transitions[0] > transitions[1] && transitions[2] == 0f, "ComputeLodScreenHeights monotonic");
        Check(AshfoxWetBinding.LodTier(transitions, 0.8f, 0) == 0, "LodTier 0");
        Check(AshfoxWetBinding.LodTier(transitions, transitions[1] + 0.01f, 0) == 1, "LodTier 1");
        Check(AshfoxWetBinding.LodTier(transitions, 0.8f, 2) == 2, "LodTier respects maxLevel");
        Check(AshfoxWetBinding.LodTier(new[] { 0.5f, 0.2f }, 0.05f, 0) == -1, "LodTier culled");
        float distSq = AshfoxWorldBatch.ChunkDistanceSq(manifest.chunks[0], 0, 0, manifest.size, manifest.chunkSize, 0f, 0f);
        Check(distSq >= 0f, "ChunkDistanceSq non-negative");

        // Real compiled meshopt v0 attributes decode + malformed rejections.
        var meshopt = wetRoot.GetProperty("meshopt");
        int count = meshopt.GetProperty("count").GetInt32();
        int stride = meshopt.GetProperty("stride").GetInt32();
        byte[] raw = Convert.FromBase64String(meshopt.GetProperty("rawBase64").GetString());
        byte[] encoded = Convert.FromBase64String(meshopt.GetProperty("encodedBase64").GetString());
        byte[] decoded = AshfoxWorldBatch.DecodeMeshoptAttributesV0(encoded, 0, encoded.Length, count, stride);
        Check(decoded != null && decoded.SequenceEqual(raw), "DecodeMeshoptAttributesV0 must match compiled bytes");
        byte[] padded = new byte[encoded.Length + 7];
        Buffer.BlockCopy(encoded, 0, padded, 5, encoded.Length);
        byte[] decodedSlice = AshfoxWorldBatch.DecodeMeshoptAttributesV0(padded, 5, encoded.Length, count, stride);
        Check(decodedSlice != null && decodedSlice.SequenceEqual(raw), "DecodeMeshoptAttributesV0 non-zero offset");
        byte[] wrongVersion = (byte[])encoded.Clone();
        wrongVersion[0] = 0xa1;
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(wrongVersion, 0, wrongVersion.Length, count, stride) == null, "reject v1 header");
        byte[] wrongMagic = (byte[])encoded.Clone();
        wrongMagic[0] = 0x90;
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(wrongMagic, 0, wrongMagic.Length, count, stride) == null, "reject bad magic");
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(null, 0, 10, count, stride) == null, "reject null meshopt");
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(encoded, 0, stride, count, stride) == null, "reject truncated meshopt");
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(encoded, 0, encoded.Length, 0, stride) == null, "reject zero count");
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(encoded, 0, encoded.Length, count, 0) == null, "reject zero stride");
        Check(AshfoxWorldBatch.DecodeMeshoptAttributesV0(encoded, 1, encoded.Length, count, stride) == null, "reject out-of-bounds offset");
        digest.Append(decoded.Length).Append(':').Append(decoded.Sum(b => (int)b)).Append(';');

        // #3377: Unity 6 URP native look bindings, linear luminance, weather, optics, zeros, rebind & restore.
        Check(Near(AshfoxWetBinding.RoughnessToSmoothness(0f), 1f) && Near(AshfoxWetBinding.RoughnessToSmoothness(0.3f), 0.7f)
            && Near(AshfoxWetBinding.RoughnessToSmoothness(1f), 0f), "roughness-to-smoothness inversion");
        Check(Near(AshfoxWetBinding.WetRoughness(0.8f, 1f, 1f, 0.12f, 1f), 0.12f)
            && Near(AshfoxWetBinding.WetRoughness(0.8f, 1f, 1f, 0f, 1f), 0f)
            && Near(AshfoxWetBinding.WetRoughness(0.8f, 0f, 1f, 0.12f, 0f), 0.8f)
            && !AshfoxWetBinding.IsEligibleWetMaterial(false, true, true)
            && AshfoxWetBinding.IsEligibleWetMaterial(false, false, true), "wet eligibility and roughness floor");
        var waterBodies = new[] {
            new ResolvedWater { id = "lake", kind = "lake", preset = "clear", foamStyle = "contact", extinctionPerMeter = new[] { 0.2f, 0.1f, 0.05f }, shoreExtinctionPerMeter = new[] { 0f, 0f, 0f }, scatterAlbedo = new[] { 0.1f, 0.2f, 0.3f }, fresnelF0 = 0.02f, fresnelMax = 0.96f, ggxRoughness = 0.05f, toksvigDistMeters = 38f, refractionStrength = 0.5f, clarity = 0.8f, underwaterClarity = 0.7f },
            new ResolvedWater { id = "zero", kind = "river", preset = "clear", foamStyle = "none", extinctionPerMeter = new[] { 0f, 0f, 0f }, shoreExtinctionPerMeter = new[] { 0f, 0f, 0f }, scatterAlbedo = new[] { 0f, 0f, 0f }, toksvigDistMeters = 1f },
        };
        Check(ResolvedWater.ResolveBody(waterBodies, 0).id == "lake" && ResolvedWater.ResolveBody(waterBodies, 1).id == "zero", "resolve two water bodies including zeros");
        ExpectThrows<FormatException>(() => ResolvedWater.ResolveBody(waterBodies, 2), "reject out-of-range water bodyIndex");
        var t0 = ResolvedWater.TransmittanceRgb(waterBodies[0].extinctionPerMeter, 0f);
        var t2 = ResolvedWater.TransmittanceRgb(waterBodies[0].extinctionPerMeter, 2f);
        Check(Near(t0[0], 1f) && Near(t2[0], Math.Exp(-0.4)) && Near(t2[2], Math.Exp(-0.1)), "Beer-Lambert depth transmittance");
        ExpectThrows<ArgumentException>(() => ResolvedWater.TransmittanceRgb(waterBodies[0].extinctionPerMeter, -1f), "reject negative water depth");
        // #3390: explicit per-primitive water body identity from GLB JSON through slot validation and rebinding.
        const System.Reflection.BindingFlags WPriv = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
        var parseDoc = typeof(AshfoxWorldBatch).GetMethod("ParseNodeDoc", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic);
        var bindWater = typeof(AshfoxWorldHandle).GetMethod("BindWaterRendererMaterials", WPriv);
        string MkWaterGlb(string matsJson, string primsJson) => $"{{\"nodes\":[{{\"name\":\"w\",\"mesh\":0}}],\"materials\":[{matsJson}],\"meshes\":[{{\"primitives\":[{primsJson}]}}]}}";
        string wAttrs = "\"attributes\":{\"_WATER_MOTION\":0}";
        void ExpectFmt(Action call, string msg)
        {
            try { call(); }
            catch (FormatException) { return; }
            catch (System.Reflection.TargetInvocationException e) when (e.InnerException is FormatException) { return; }
            throw new Exception(msg);
        }
        var parsedTwo = (AshfoxGltfNodeDocument)parseDoc.Invoke(null, new object[] { MkWaterGlb("{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":0}}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":1,{wAttrs}}}") });
        Check(parsedTwo.materials[0].extras.ashfoxWater.bodyIndex == 1 && parsedTwo.materials[1].extras.ashfoxWater.bodyIndex == 0, "GLB JSON preserves explicit [1,0]");
        var parsedNonWater = (AshfoxGltfNodeDocument)parseDoc.Invoke(null, new object[] { MkWaterGlb("{}", "{\"material\":0,\"attributes\":{\"POSITION\":0}}") });
        Check(parsedNonWater.materials[0]?.extras?.ashfoxWater == null, "non-water primitive without ashfoxWater allowed");
        var parsedRep0 = (AshfoxGltfNodeDocument)parseDoc.Invoke(null, new object[] { MkWaterGlb("{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":0}}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":0,{wAttrs}}}") });
        Check(AshfoxWorldBatch.ResolveGlbWaterBodies(parsedRep0.materials.Select(m => m?.extras?.ashfoxWater?.bodyIndex).ToArray(), parsedRep0.meshes[0].primitives.Select(p => p.material).ToArray(), "m").SequenceEqual(new int?[] { 0, 0 }), "repeated explicit zero preserved");
        foreach (var (lbl, mJson, pJson) in new[] {
            ("missing second extras", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{}", $"{{\"material\":0,{wAttrs}}},{{\"material\":1,{wAttrs}}}"),
            ("missing ashfoxWater", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{\"extras\":{}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":1,{wAttrs}}}"),
            ("omitted bodyIndex", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{\"extras\":{\"ashfoxWater\":{}}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":1,{wAttrs}}}"),
            ("malformed bodyIndex", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":\"0\"}}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":1,{wAttrs}}}"),
            ("invalid material ref", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}},{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":0}}}", $"{{\"material\":0,{wAttrs}}},{{\"material\":\"bad\",{wAttrs}}}"),
            ("missing material ref", "{\"extras\":{\"ashfoxWater\":{\"bodyIndex\":1}}}", $"{{\"material\":0,{wAttrs}}},{{{wAttrs}}}"),
        }) ExpectFmt(() => parseDoc.Invoke(null, new object[] { MkWaterGlb(mJson, pJson) }), "reject GLB " + lbl);
        var wBindRt = new AshfoxRuntime();
        var wBind = wBindRt.LoadWorldFromJson(manifestJson);
        wBind.Manifest.water = waterBodies;
        var wRenderer = new MeshRenderer { name = "water_two", sharedMaterials = new[] { new Material((Shader)null) { name = "init0" }, new Material((Shader)null) { name = "init1" } } };
        var wMeta = new AshfoxNodeMeta();
        var sharedMats = (System.Collections.IDictionary)typeof(AshfoxWorldHandle).GetField("_sharedChunkMaterials", WPriv).GetValue(wBind);
        var waterList = (List<Material>)typeof(AshfoxWorldHandle).GetField("_waterMaterials", WPriv).GetValue(wBind);
        var waterSet = (HashSet<Material>)typeof(AshfoxWorldHandle).GetField("_waterMatSet", WPriv).GetValue(wBind);
        var badSlotCases = new[] { (int?[])null, new int?[] { 1 }, new int?[] { 1, null }, new int?[] { 1, 2 } };
        void CheckBadSlots(string phase)
        {
            var (m0, m1) = (wRenderer.sharedMaterials[0], wRenderer.sharedMaterials[1]);
            var (cS, cL, cT) = (sharedMats.Count, waterList.Count, waterSet.Count);
            foreach (var badSlots in badSlotCases)
            {
                wMeta.waterBodies = badSlots;
                ExpectFmt(() => bindWater.Invoke(wBind, new object[] { wRenderer, wMeta }), "reject bad " + phase);
                Check(ReferenceEquals(wRenderer.sharedMaterials[0], m0) && ReferenceEquals(wRenderer.sharedMaterials[1], m1)
                    && sharedMats.Count == cS && waterList.Count == cL && waterSet.Count == cT, phase + " preserves bindings and caches");
            }
        }
        CheckBadSlots("initial water slots");
        wMeta.waterBodies = new int?[] { 1, 0 };
        bindWater.Invoke(wBind, new object[] { wRenderer, wMeta });
        Check(wRenderer.sharedMaterials[0].name.StartsWith("zero (") && wRenderer.sharedMaterials[1].name.StartsWith("lake ("), "explicit [1,0] survives rebinding");
        CheckBadSlots("water rebind");
        var soloMat = new Material((Shader)null) { name = "custom_water" };
        var soloR = new MeshRenderer { name = "solo", sharedMaterials = new[] { soloMat } };
        wBind.ConfigureWorldAtmosphere(waterRenderers: new Renderer[] { soloR });
        Check(ReferenceEquals(soloR.sharedMaterials[0], soloMat) && soloMat.name == "custom_water", "standalone renderer keeps own material");
        wBind.Dispose(); wBindRt.DisposeWorlds();
        var lookRuntime = new AshfoxRuntime();
        string MkAtmoJson(string stage, double el, double[] sunKey, double[] skyBounce, double fog, double ev, double cov, double den, string weatherJson, string floorJson)
        {
            var doc = JsonNode.Parse(manifestJson).AsObject();
            var at = doc["atmosphere"].AsObject();
            at["sunElevationDeg"] = el; at["fogDensity"] = fog; at["exposureEv"] = ev;
            at["sunKeyRgb"] = new JsonArray(sunKey[0], sunKey[1], sunKey[2]);
            at["skyBounceRgb"] = new JsonArray(skyBounce[0], skyBounce[1], skyBounce[2]);
            at["clouds"] = new JsonObject { ["altitude"] = 220, ["coverage"] = cov, ["density"] = den };
            if (weatherJson != null) at["weather"] = JsonNode.Parse(weatherJson); else at.Remove("weather");
            if (floorJson != null) at["grade"]["wetRoughnessFloor"] = JsonNode.Parse(floorJson); else at["grade"].AsObject().Remove("wetRoughnessFloor");
            doc["worldState"]["defaultStage"] = stage;
            doc["worldState"]["timeStages"] = new JsonArray(new JsonObject { ["stage"] = stage, ["sunElevationDeg"] = el, ["sunAzimuthDeg"] = 180, ["skyColor"] = "#4c88d4", ["horizonColor"] = "#c4def5", ["fogColor"] = "#cfe4f7", ["fogDensity"] = fog, ["ambientRgb"] = new JsonArray(0.9, 0.92, 0.96) });
            return doc.ToJsonString();
        }
        var rows = new (string label, string json, double expOvercast, bool expFog, bool expWeather, double expRatio, bool checkInf, double expFloor)[] {
            ("clear_noon_ref", MkAtmoJson("noon", 55, new[] { 1.0, 1.0, 1.0 }, new[] { 0.2, 0.2, 0.2 }, 0.001, 0.5, 0.0, 1.0, null, "0.12"), 0.0, true, false, Math.Sin(55 * Math.PI / 180) / 0.2, false, 0.12),
            ("overcast_rain", MkAtmoJson("noon", 55, new[] { 0.6, 0.6, 0.6 }, new[] { 0.3, 0.3, 0.3 }, 0.003, -0.5, 1.0, 1.0, "{\"rain\":0.8,\"wetness\":0.9,\"puddleLevel\":0.6,\"rippleRate\":1.2}", null), 1.0, true, true, 0.6 * Math.Sin(55 * Math.PI / 180) / 0.3, false, 0.12),
            ("night", MkAtmoJson("night", -18, new[] { 0.2, 0.25, 0.4 }, new[] { 0.05, 0.06, 0.1 }, 0.002, -1.5, 0.2, 0.5, null, null), 0.1, true, false, 0.0, false, 0.12),
            ("zero_sky", MkAtmoJson("noon", 30, new[] { 1.0, 1.0, 1.0 }, new[] { 0.0, 0.0, 0.0 }, 0.001, 0.0, 0.0, 0.0, null, "0.0"), 0.0, true, false, 0.0, true, 0.0),
            ("all_zeros", MkAtmoJson("noon", 30, new[] { 0.0, 0.0, 0.0 }, new[] { 0.0, 0.0, 0.0 }, 0.0, 0.0, 0.0, 0.0, "{\"rain\":0,\"wetness\":0,\"puddleLevel\":0,\"rippleRate\":0}", "0.0"), 0.0, false, true, 0.0, false, 0.0),
        };
        RenderSettings.fog = true; RenderSettings.fogMode = FogMode.Linear; RenderSettings.fogDensity = 0.25f;
        RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Flat; RenderSettings.ambientIntensity = 3.5f; RenderSettings.sun = null;
        var hostSun = new Light { type = LightType.Point, color = new Color(1f, 0f, 0f), intensity = 7f };
        foreach (var (label, json, expOvercast, expFog, expWeather, expRatio, checkInf, expFloor) in rows)
        {
            var rw = lookRuntime.LoadWorldFromJson(json);
            rw.ConfigureWorldAtmosphere(hostSun);
            var nl = rw.CurrentNativeLook;
            var gLin = AshfoxWorldHandle.DecodeSrgbBytesToLinear(rw.Manifest.atmosphere.groundBounceRgb);
            Check(Near(nl.overcastFactor, expOvercast) && nl.fogEnabled == expFog && RenderSettings.fog == expFog && nl.hasWeather == expWeather && Near(nl.wetRoughnessFloor, expFloor), label + " look state");
            Check(Near(nl.groundLinearRgb.x, gLin.x) && Near(nl.groundLinearRgb.y, gLin.y) && Near(nl.groundLinearRgb.z, gLin.z), label + " single sRGB decode");
            Check(checkInf ? (float.IsPositiveInfinity(nl.directToSkyRatio) && nl.skyHorizontalLuminance == 0f && nl.directHorizontalLuminance > 0f) : Near(nl.directToSkyRatio, expRatio, 1e-3), label + " direct-to-sky ratio");
            if (label is "clear_noon_ref" or "night") { var sb = rw.Manifest.atmosphere.skyBounceRgb; var eq = Color.Lerp(Color.Lerp(new Color(gLin.x, gLin.y, gLin.z), new Color(sb[0], sb[1], sb[2]), 0.5f), new Color(sb[0], sb[1], sb[2]), (float)expOvercast * 0.45f); Check(RenderSettings.ambientMode == UnityEngine.Rendering.AmbientMode.Trilight && Near(RenderSettings.ambientSkyColor.r, sb[0]) && Near(RenderSettings.ambientSkyColor.g, sb[1]) && Near(RenderSettings.ambientSkyColor.b, sb[2]) && Near(RenderSettings.ambientGroundColor.r, gLin.x) && Near(RenderSettings.ambientGroundColor.g, gLin.y) && Near(RenderSettings.ambientGroundColor.b, gLin.z) && Near(RenderSettings.ambientEquatorColor.r, eq.r) && Near(RenderSettings.ambientEquatorColor.g, eq.g) && Near(RenderSettings.ambientEquatorColor.b, eq.b) && Near(RenderSettings.ambientIntensity, 3.5f), label + " trilight linear HDR"); }
            if (label == "clear_noon_ref") Check(nl.directToSkyRatio >= 4.0 && nl.directToSkyRatio <= 5.0, "clear noon 4-5:1 ref");
            if (label == "overcast_rain") Check(Near(nl.sunIntensity, 0.6) && Near(nl.rain, 0.8) && Near(nl.wetness, 0.9) && Near(nl.puddleLevel, 0.6) && Near(nl.rippleRate, 1.2), "overcast rain no double-attenuation");
            if (label == "all_zeros") Check(nl.sunIntensity == 0f && nl.exposureEv == 0f && nl.fogDensity == 0f && nl.hasWetRoughnessFloor, "valid zeros preserved");
            rw.ConfigureWorldAtmosphere(hostSun);
            Check(Near(nl.sunIntensity, rw.CurrentNativeLook.sunIntensity) && Near(RenderSettings.fogDensity, rw.CurrentNativeLook.fogDensity), label + " repeated bind idempotent");
            if (label == "clear_noon_ref")
            {
                ExpectThrows<ArgumentException>(() => rw.ConfigureWorldAtmosphere(hostSun, postVolume: new MeshRenderer()), "reject unsupported postVolume target");
                var other = new UnityEngine.Object { name = "unrelated" };
                var origA = new UnityEngine.Rendering.VolumeProfile { name = "A" };
                var caA = origA.Add<UnityEngine.Rendering.Universal.ColorAdjustments>(); caA.postExposure.overrideState = true; caA.postExposure.value = 0.75f; origA.components.Add(other);
                var vol = new UnityEngine.Rendering.Volume { sharedProfile = origA };
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: vol);
                var owned1 = vol.RawProfile;
                Check(owned1 != null && !ReferenceEquals(owned1, origA) && owned1.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var oCa1) && oCa1.postExposure.overrideState && Near(oCa1.postExposure.value, nl.exposureEv) && Near(caA.postExposure.value, 0.75f) && owned1.components.Contains(other), "volume binds isolated profile clone");
                rw.ConfigureWorldAtmosphere(hostSun, postVolume: vol);
                var owned2 = vol.RawProfile;
                Check(owned2 != null && !ReferenceEquals(owned2, owned1) && !ReferenceEquals(owned2, origA) && UnityEngine.Object.Destroyed.Contains(owned1), "repeated bind replaces owned clone");
                rw.UnbindWorldAtmosphere();
                Check(ReferenceEquals(vol.sharedProfile, origA) && !vol.HasInstantiatedProfile() && UnityEngine.Object.Destroyed.Contains(owned2) && !UnityEngine.Object.Destroyed.Contains(origA), "volume restores sharedProfile and clears owned clone");
                rw.ConfigureWorldAtmosphere(hostSun, postVolume: vol);
                var owned3 = vol.RawProfile; var repl = new UnityEngine.Rendering.VolumeProfile { name = "C" }; vol.profile = repl; vol.sharedProfile = repl;
                rw.UnbindWorldAtmosphere();
                Check(ReferenceEquals(vol.RawProfile, repl) && ReferenceEquals(vol.sharedProfile, repl) && !UnityEngine.Object.Destroyed.Contains(repl) && UnityEngine.Object.Destroyed.Contains(owned3), "teardown preserves host replacement over owned clone");
                var hostB = new UnityEngine.Rendering.VolumeProfile { name = "B" };
                var caB = hostB.Add<UnityEngine.Rendering.Universal.ColorAdjustments>(); caB.postExposure.overrideState = false; caB.postExposure.value = -0.25f; hostB.components.Add(other);
                var volB = new UnityEngine.Rendering.Volume { sharedProfile = origA, RawProfile = hostB };
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB);
                Check(ReferenceEquals(volB.sharedProfile, origA) && ReferenceEquals(volB.RawProfile, hostB) && caB.postExposure.overrideState && Near(caB.postExposure.value, nl.exposureEv) && hostB.components.Contains(other), "host profile identity and unrelated components preserved");
                rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB);
                var badVol = new UnityEngine.Rendering.Volume { sharedProfile = new UnityEngine.Rendering.VolumeProfile { allowAdd = false } };
                ExpectThrows<InvalidOperationException>(() => rw.ConfigureWorldAtmosphere(hostSun, postVolume: badVol), "reject volume without writable postExposure");
                Check(!badVol.HasInstantiatedProfile() && UnityEngine.Object.Destroyed.Count == 1 && !UnityEngine.Object.Destroyed.Contains(badVol.sharedProfile) && ReferenceEquals(volB.RawProfile, hostB) && caB.postExposure.overrideState, "failed volume setup cleans temp clone without dropping prior bind");
                rw.UnbindWorldAtmosphere();
                Check(ReferenceEquals(volB.sharedProfile, origA) && ReferenceEquals(volB.RawProfile, hostB) && !UnityEngine.Object.Destroyed.Contains(hostB) && !caB.postExposure.overrideState && Near(caB.postExposure.value, -0.25f) && hostB.components.Contains(other), "host profile preserved and exposure restored on unbind");
                rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB); volB.profile = repl; rw.UnbindWorldAtmosphere();
                Check(ReferenceEquals(volB.RawProfile, repl) && !UnityEngine.Object.Destroyed.Contains(repl) && !UnityEngine.Object.Destroyed.Contains(hostB) && !caB.postExposure.overrideState && Near(caB.postExposure.value, -0.25f), "teardown preserves host replacement over host profile");
                var hostB2 = new UnityEngine.Rendering.VolumeProfile { name = "B2" }; hostB2.components.Add(other);
                var volB2 = new UnityEngine.Rendering.Volume { sharedProfile = origA, RawProfile = hostB2 };
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCa) && addedCa.postExposure.overrideState && Near(addedCa.postExposure.value, nl.exposureEv), "host profile without ColorAdjustments adds exposure override");
                rw.UnbindWorldAtmosphere(); rw.UnbindWorldAtmosphere();
                Check(!hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out _) && hostB2.components.Contains(other) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCa)) == 1 && !UnityEngine.Object.Destroyed.Contains(hostB2), "unbind removes and destroys only added ColorAdjustments once");
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaGone), "hostB2 adds ColorAdjustments before removal");
                hostB2.components.Remove(addedCaGone); rw.UnbindWorldAtmosphere();
                Check(!hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out _) && hostB2.components.Contains(other) && !UnityEngine.Object.Destroyed.Contains(addedCaGone) && !UnityEngine.Object.Destroyed.Contains(hostB2), "unbind leaves absent ColorAdjustments alone");
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaRepl), "hostB2 adds ColorAdjustments before profile replacement");
                volB2.profile = repl; rw.UnbindWorldAtmosphere();
                Check(ReferenceEquals(volB2.RawProfile, repl) && !UnityEngine.Object.Destroyed.Contains(repl) && !hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out _) && hostB2.components.Contains(other) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCaRepl)) == 1 && !UnityEngine.Object.Destroyed.Contains(hostB2), "teardown preserves whole-profile replacement over hostB2");
                volB2.profile = hostB2;
                var compB = new UnityEngine.Rendering.Universal.ColorAdjustments { postExposure = { overrideState = true, value = 1.25f } };
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaB) && !ReferenceEquals(addedCaB, compB), "hostB2 adds A before replacement B");
                hostB2.components.Remove(addedCaB); hostB2.components.Add(compB); rw.UnbindWorldAtmosphere(); rw.UnbindWorldAtmosphere();
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var keptB) && ReferenceEquals(keptB, compB) && hostB2.components.Contains(compB) && compB.postExposure.overrideState && Near(compB.postExposure.value, 1.25f) && !UnityEngine.Object.Destroyed.Contains(compB) && !UnityEngine.Object.Destroyed.Contains(addedCaB) && hostB2.components.Contains(other) && !UnityEngine.Object.Destroyed.Contains(hostB2), "repeated unbind preserves replacement ColorAdjustments B");
                hostB2.components.Remove(compB); compB.postExposure.overrideState = true; compB.postExposure.value = 0.5f;
                UnityEngine.Object.Destroyed.Clear(); rw.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaDup), "hostB2 adds A before coexisting B");
                hostB2.components.Insert(0, compB); rw.UnbindWorldAtmosphere();
                Check(!hostB2.components.Contains(addedCaDup) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCaDup)) == 1 && hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var keptDup) && ReferenceEquals(keptDup, compB) && compB.postExposure.overrideState && Near(compB.postExposure.value, 0.5f) && !UnityEngine.Object.Destroyed.Contains(compB), "unbind removes only owned A when host B precedes it");
                hostB2.components.Remove(compB); compB.postExposure.overrideState = false; compB.postExposure.value = 1.25f;
                var rwB2 = lookRuntime.LoadWorldFromJson(json);
                UnityEngine.Object.Destroyed.Clear(); rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaR), "hostB2 adds A before rebind replacement");
                addedCaR.postExposure.overrideState = false; addedCaR.postExposure.value = -9f; RenderSettings.fogDensity = 0.77f;
                Check(rwB2.SetTimeStage("noon") != null && addedCaR.postExposure.overrideState && Near(addedCaR.postExposure.value, nl.exposureEv) && Near(RenderSettings.fogDensity, nl.fogDensity), "live stage update writes bound exposure");
                var reusedProf = new UnityEngine.Rendering.VolumeProfile { name = "reused" };
                addedCaR.postExposure.overrideState = false; addedCaR.postExposure.value = -3f;
                compB.postExposure.overrideState = false; compB.postExposure.value = 2.25f;
                hostB2.components.Remove(addedCaR); reusedProf.components.Add(addedCaR); hostB2.components.Add(compB); RenderSettings.fogDensity = 0.77f;
                Check(rwB2.SetTimeStage("noon") != null && !addedCaR.postExposure.overrideState && Near(addedCaR.postExposure.value, -3f) && !compB.postExposure.overrideState && Near(compB.postExposure.value, 2.25f) && Near(RenderSettings.fogDensity, nl.fogDensity), "stage update skips detached A and replacement B while continuing globals");
                rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var reboundB) && ReferenceEquals(reboundB, compB) && compB.postExposure.overrideState && Near(compB.postExposure.value, nl.exposureEv) && !UnityEngine.Object.Destroyed.Contains(compB) && !UnityEngine.Object.Destroyed.Contains(addedCaR), "same-volume rebind preserves and binds replacement B");
                rwB2.UnbindWorldAtmosphere();
                Check(hostB2.components.Contains(compB) && !compB.postExposure.overrideState && Near(compB.postExposure.value, 2.25f) && !UnityEngine.Object.Destroyed.Contains(compB), "unbind after rebind restores replacement B exposure");
                hostB2.components.Remove(compB);
                var replCa = new UnityEngine.Rendering.Universal.ColorAdjustments { postExposure = { overrideState = false, value = 3.25f } };
                var replProf = new UnityEngine.Rendering.VolumeProfile { name = "replP" }; replProf.components.Add(replCa);
                UnityEngine.Object.Destroyed.Clear(); rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaP), "hostB2 adds A before profile swap");
                addedCaP.postExposure.overrideState = false; addedCaP.postExposure.value = -4f;
                volB2.profile = replProf; RenderSettings.fogDensity = 0.77f;
                Check(rwB2.SetTimeStage("noon") != null && !addedCaP.postExposure.overrideState && Near(addedCaP.postExposure.value, -4f) && !replCa.postExposure.overrideState && Near(replCa.postExposure.value, 3.25f) && Near(RenderSettings.fogDensity, nl.fogDensity), "stage update skips detached and swapped profiles");
                rwB2.UnbindWorldAtmosphere();
                Check(ReferenceEquals(volB2.RawProfile, replProf) && !replCa.postExposure.overrideState && Near(replCa.postExposure.value, 3.25f) && !hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out _) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCaP)) == 1, "unbind preserves swapped profile and cleans owned A");
                volB2.profile = hostB2; caA.postExposure.overrideState = false; caA.postExposure.value = -6f;
                UnityEngine.Object.Destroyed.Clear(); rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaNull), "hostB2 adds A before profile clear");
                addedCaNull.postExposure.overrideState = false; addedCaNull.postExposure.value = -5f; volB2.RawProfile = null;
                Check(rwB2.SetTimeStage("noon") != null && !volB2.HasInstantiatedProfile() && !addedCaNull.postExposure.overrideState && Near(addedCaNull.postExposure.value, -5f) && !caA.postExposure.overrideState && Near(caA.postExposure.value, -6f), "stage update skips uninstantiated profile without lazy clone");
                rwB2.UnbindWorldAtmosphere();
                Check(!volB2.HasInstantiatedProfile() && !hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out _) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCaNull)) == 1, "unbind clears owned A without lazy clone");
                volB2.profile = hostB2;
                UnityEngine.Object.Destroyed.Clear(); rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaF), "hostB2 adds A before parameter swap");
                var oldP = addedCaF.postExposure; oldP.overrideState = false; oldP.value = -7f;
                var newP = new UnityEngine.Rendering.Universal.FloatParameter { overrideState = false, value = 4.25f }; addedCaF.postExposure = newP;
                Check(rwB2.SetTimeStage("noon") != null && !oldP.overrideState && Near(oldP.value, -7f) && !newP.overrideState && Near(newP.value, 4.25f), "stage update skips detached and replaced postExposure on owned A");
                rwB2.UnbindWorldAtmosphere();
                Check(!oldP.overrideState && Near(oldP.value, -7f) && !newP.overrideState && Near(newP.value, 4.25f) && UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, addedCaF)) == 1, "unbind destroys owned A without writing detached or replaced parameter");
                volB.profile = hostB; caB.postExposure.overrideState = true; caB.postExposure.value = 0.25f;
                rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB);
                var oldB = caB.postExposure; oldB.overrideState = false; oldB.value = -8f;
                var newB = new UnityEngine.Rendering.Universal.FloatParameter { overrideState = false, value = 5.25f }; caB.postExposure = newB;
                Check(rwB2.SetTimeStage("noon") != null && !oldB.overrideState && Near(oldB.value, -8f) && !newB.overrideState && Near(newB.value, 5.25f), "stage update skips replaced postExposure on host component");
                rwB2.UnbindWorldAtmosphere();
                Check(!oldB.overrideState && Near(oldB.value, -8f) && !newB.overrideState && Near(newB.value, 5.25f) && ReferenceEquals(caB.postExposure, newB), "unbind skips restoring detached postExposure on host component");
                rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB);
                Check(newB.overrideState && Near(newB.value, nl.exposureEv) && !oldB.overrideState && Near(oldB.value, -8f), "rebind acquires replacement postExposure parameter");
                rwB2.UnbindWorldAtmosphere();
                Check(!newB.overrideState && Near(newB.value, 5.25f) && !oldB.overrideState && Near(oldB.value, -8f), "unbind restores replacement postExposure parameter");
                compB.postExposure.overrideState = true; compB.postExposure.value = 1.25f;
                UnityEngine.Object.Destroyed.Clear(); rwB2.ConfigureWorldAtmosphere(hostSun, postVolume: volB2);
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var addedCaD), "hostB2 adds A before dispose replacement");
                hostB2.components.Remove(addedCaD); hostB2.components.Add(compB); rwB2.Dispose();
                Check(hostB2.TryGet<UnityEngine.Rendering.Universal.ColorAdjustments>(out var disposedB) && ReferenceEquals(disposedB, compB) && hostB2.components.Contains(compB) && compB.postExposure.overrideState && Near(compB.postExposure.value, 1.25f) && !UnityEngine.Object.Destroyed.Contains(compB) && !UnityEngine.Object.Destroyed.Contains(addedCaD) && hostB2.components.Contains(other), "dispose preserves replacement ColorAdjustments B");
            }
            rw.UnbindWorldAtmosphere(); rw.UnbindWorldAtmosphere(); rw.Dispose();
        }
        var badFloor = MkAtmoJson("noon", 55, new[] { 1.0, 1.0, 1.0 }, new[] { 0.2, 0.2, 0.2 }, 0.001, 0.0, 0.0, 1.0, null, "1.5");
        ExpectThrows<FormatException>(() => lookRuntime.LoadWorldFromJson(badFloor), "reject out-of-range wetRoughnessFloor on load");
        var badW = lookRuntime.LoadWorldFromJson(rows[0].json);
        badW.Manifest.atmosphere.grade.wetRoughnessFloor = 1.5f;
        ExpectThrows<InvalidDataException>(() => badW.ConfigureWorldAtmosphere(hostSun), "reject out-of-range wetRoughnessFloor before mutation");
        Check(RenderSettings.fog && Near(RenderSettings.fogDensity, 0.25f) && hostSun.type == LightType.Point && Near(hostSun.intensity, 7f), "failed bind and unbind restore host state");
        var otherSun = new Light { type = LightType.Point, color = new Color(0f, 1f, 0f), intensity = 3f };
        var w1 = lookRuntime.LoadWorldFromJson(rows[0].json); var w2 = lookRuntime.LoadWorldFromJson(rows[1].json);
        w1.ConfigureWorldAtmosphere(hostSun); w2.ConfigureWorldAtmosphere(otherSun); w1.Dispose();
        Check(Near(RenderSettings.fogDensity, w2.CurrentNativeLook.fogDensity) && hostSun.type == LightType.Point && Near(hostSun.intensity, 7f), "disposing non-owner preserves live world globals and restores own light");
        w2.Dispose(); badW.Dispose(); lookRuntime.DisposeWorlds();
        Check(RenderSettings.fog && RenderSettings.fogMode == FogMode.Linear && Near(RenderSettings.fogDensity, 0.25f)
            && RenderSettings.ambientMode == UnityEngine.Rendering.AmbientMode.Flat && Near(RenderSettings.ambientIntensity, 3.5f)
            && RenderSettings.sun == null && otherSun.type == LightType.Point && Near(otherSun.intensity, 3f) && Near(hostSun.color.r, 1f), "full restore after multi-world dispose");
        return digest.ToString();
    }

    static string RunAmbience(JsonElement wetRoot)
    {
        var digest = new StringBuilder();
        using var vecDoc = JsonDocument.Parse(File.ReadAllText("ambience.json"));
        var root = vecDoc.RootElement;
        double tol = root.GetProperty("tolerance").GetDouble();
        foreach (var item in root.GetProperty("distanceGain").EnumerateArray())
        {
            double actual = AmbienceMath.DistanceGain(
                item.GetProperty("distanceM").GetDouble(),
                item.GetProperty("innerRadiusM").GetDouble(),
                item.GetProperty("outerRadiusM").GetDouble());
            Check(Near(actual, item.GetProperty("expected").GetDouble(), tol), "AmbienceMath.DistanceGain");
            digest.Append(FormatDouble(actual)).Append(',');
        }
        foreach (var item in root.GetProperty("polylineProjection").EnumerateArray())
        {
            var path = item.GetProperty("points").EnumerateArray().Select(Point3).ToArray();
            var got = AmbienceMath.Project(Point3(item.GetProperty("point")), path);
            var exp = item.GetProperty("expected");
            var expC = Point3(exp.GetProperty("closest"));
            Check(Near(got.closest.x, expC.x, tol) && Near(got.closest.y, expC.y, tol) && Near(got.closest.z, expC.z, tol)
                && Near(got.distance, exp.GetProperty("distance").GetDouble(), tol)
                && got.segmentIndex == exp.GetProperty("segmentIndex").GetInt32()
                && Near(got.t, exp.GetProperty("t").GetDouble(), tol), "AmbienceMath.Project");
            digest.Append(FormatDouble(got.distance)).Append(',');
        }
        foreach (var item in root.GetProperty("outdoorBedOcclusion").EnumerateArray())
        {
            double? open = item.GetProperty("openness").ValueKind == JsonValueKind.Null
                ? null : item.GetProperty("openness").GetDouble();
            var got = AmbienceMath.Bed(open);
            var exp = item.GetProperty("expected");
            Check(Near(got.gainDb, exp.GetProperty("gainDb").GetDouble(), tol)
                && Near(got.gain, exp.GetProperty("gain").GetDouble(), tol)
                && Near(got.lowPassHz, exp.GetProperty("lowPassHz").GetDouble(), 1e-2), "AmbienceMath.Bed");
            digest.Append(FormatDouble(got.gain)).Append(',');
        }
        foreach (var item in root.GetProperty("crossEnclosureOcclusion").EnumerateArray())
        {
            var rooms = item.GetProperty("enclosures").EnumerateArray().Select(r => new AmbienceMath.Boundary(
                r.GetProperty("openness").GetDouble(),
                r.GetProperty("adjacent").EnumerateArray().Select(n => n.GetInt32()).ToArray())).ToArray();
            var got = AmbienceMath.Cross(
                item.GetProperty("listenerEnclosure").GetInt32(),
                item.GetProperty("emitterEnclosure").GetInt32(), rooms);
            var exp = item.GetProperty("expected");
            Check(Near(got.gainDb, exp.GetProperty("gainDb").GetDouble(), tol)
                && Near(got.gain, exp.GetProperty("gain").GetDouble(), tol)
                && Near(got.lowPassHz, exp.GetProperty("lowPassHz").GetDouble(), 1e-2), "AmbienceMath.Cross");
            digest.Append(FormatDouble(got.lowPassHz)).Append(',');
        }
        foreach (var item in root.GetProperty("crossfadeAlpha").EnumerateArray())
        {
            double actual = AmbienceMath.Crossfade(
                item.GetProperty("dtSeconds").GetDouble(),
                item.GetProperty("crossfadeSeconds").GetDouble());
            Check(Near(actual, item.GetProperty("expected").GetDouble(), tol), "AmbienceMath.Crossfade");
            digest.Append(FormatDouble(actual)).Append(',');
        }
        foreach (var item in root.GetProperty("voicePriority").EnumerateArray())
        {
            var inp = item.GetProperty("input");
            double actual = AmbienceMath.Priority(
                inp.GetProperty("effectiveGain").GetDouble(),
                inp.GetProperty("distanceM").GetDouble(),
                inp.GetProperty("outerRadiusM").GetDouble(),
                inp.GetProperty("sameEnclosure").GetBoolean(),
                inp.GetProperty("weatherCoupled").GetBoolean(),
                inp.GetProperty("isBed").GetBoolean());
            Check(Near(actual, item.GetProperty("expected").GetDouble(), tol), "AmbienceMath.Priority");
            digest.Append(FormatDouble(actual)).Append(',');
        }

        // Spatial AmbienceGrid evaluation on view.json ambience section.
        var viewParsed = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(File.ReadAllText("view.json")).ReadDocument();
        var section = (Dictionary<string, object>)viewParsed["ambience"];
        Check(AshfoxAmbienceWire.SectionError(section) == null, "valid view.json ambience section");
        var grid = new AmbienceGrid(section);
        int indoorRoom = grid.RoomAt(new AmbienceMath.Point(0, 0, 0));
        int outdoorRoom = grid.RoomAt(new AmbienceMath.Point(5, 0, 0));
        Check(indoorRoom == 0 && grid.Space(indoorRoom) == "stone_hall", "indoor enclosure space");
        Check(outdoorRoom == -1 && grid.Space(outdoorRoom) == "outdoor", "outdoor space");
        // AmbienceGrid.Rank reuses its internal scratch list to avoid per-frame allocations;
        // snapshot each pass before issuing the next Rank query.
        var indoorRank = grid.Rank(new AmbienceMath.Point(0, 0, 0), indoorRoom, 15, 0, 0).ToArray();
        var outdoorRank = grid.Rank(new AmbienceMath.Point(5, 0, 0), outdoorRoom, 15, 0, 0).ToArray();
        Check(indoorRank.Length == 2 && outdoorRank.Length == 2, "AmbienceGrid ranks both emitters");
        Check(indoorRank[0].priority > indoorRank[1].priority && outdoorRank[0].priority > outdoorRank[1].priority,
            "AmbienceGrid priorities descend");
        Check(grid.Filter(indoorRoom, indoorRank[0].track).gainDb < -10 && grid.Filter(outdoorRoom, outdoorRank[0].track).gainDb == 0,
            "AmbienceGrid cross-enclosure occlusion");
        var boxPos = indoorRank[0].track.Position(new AmbienceMath.Point(0, 0, 0));
        var linePos = indoorRank[1].track.Position(new AmbienceMath.Point(0, 0, 0));
        Check(Near(boxPos.x, 2) && Near(linePos.x, 4), "AmbienceGrid emitter nearest positions");
        var outLinePos = outdoorRank[0].track.Position(new AmbienceMath.Point(5, 0, 0));
        var outBoxPos = outdoorRank[1].track.Position(new AmbienceMath.Point(5, 0, 0));
        Check(Near(outLinePos.x, 4) && Near(outBoxPos.x, 3), "AmbienceGrid outdoor emitter nearest positions");
        digest.Append(FormatDouble(indoorRank[0].priority)).Append(':').Append(FormatDouble(outdoorRank[0].priority)).Append(';');

        // AmbienceWire enclosure graph + 3-axis bed overlap validation.
        string DenseGraphJson(bool asymmetric, bool duplicate)
        {
            var enclosures = new JsonArray();
            for (int i = 0; i < 16; i++)
            {
                var adj = new JsonArray();
                for (int j = 0; j < 16; j++)
                {
                    if (j == i) continue;
                    if (asymmetric && i == 15 && j == 0) continue;
                    adj.Add(j);
                }
                if (duplicate && i == 0) adj.Add(1);
                enclosures.Add(new JsonObject
                {
                    ["id"] = $"r{i}",
                    ["min"] = new JsonArray(i * 4, 0, 0),
                    ["max"] = new JsonArray(i * 4 + 2, 3, 2),
                    ["space"] = "stone_hall",
                    ["openness"] = 0.25,
                    ["adjacent"] = adj,
                });
            }
            return new JsonObject
            {
                ["emitters"] = new JsonArray(),
                ["enclosures"] = enclosures,
                ["beds"] = new JsonArray(),
                ["presets"] = new JsonObject(),
            }.ToJsonString();
        }
        Check(AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(DenseGraphJson(false, false)).ReadDocument()) == null,
            "dense symmetric enclosure graph accepted");
        Check(AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(DenseGraphJson(true, false)).ReadDocument()) != null,
            "asymmetric enclosure graph rejected");
        Check(AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(DenseGraphJson(false, true)).ReadDocument()) != null,
            "duplicate adjacent index rejected");

        var ambFix = wetRoot.GetProperty("ambienceFixture");
        var baseAmb = JsonNode.Parse(ambFix.GetProperty("base").GetRawText()).AsObject();
        var sampleBed = JsonNode.Parse(ambFix.GetProperty("bed").GetRawText()).AsObject();
        var sampleEnc = JsonNode.Parse(ambFix.GetProperty("enclosure").GetRawText()).AsObject();
        Check(AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(baseAmb.ToJsonString()).ReadDocument()) == null,
            "base ambienceFixture accepted");
        foreach (var (bedMin, bedMax, expectOverlap) in new[] {
            (new[] { 10, 0, 10 }, new[] { 12, 2, 12 }, true),
            (new[] { 0, 0, 10 }, new[] { 9, 2, 12 }, false),
            (new[] { 10, 3, 10 }, new[] { 12, 5, 12 }, false),
            (new[] { 10, 0, 0 }, new[] { 12, 2, 9 }, false),
        })
        {
            var probe = JsonNode.Parse(baseAmb.ToJsonString()).AsObject();
            var b = JsonNode.Parse(sampleBed.ToJsonString()).AsObject();
            b["min"] = new JsonArray(bedMin[0], bedMin[1], bedMin[2]);
            b["max"] = new JsonArray(bedMax[0], bedMax[1], bedMax[2]);
            probe["beds"] = new JsonArray(b);
            probe["enclosures"] = new JsonArray(sampleEnc.DeepClone());
            string err = AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(probe.ToJsonString()).ReadDocument());
            Check((err != null) == expectOverlap, $"3-axis bed overlap check expected={expectOverlap} got={err}");
        }
        var missingPreset = JsonNode.Parse(baseAmb.ToJsonString()).AsObject();
        missingPreset["presets"].AsObject().Clear();
        Check(AshfoxAmbienceWire.SectionError(new AshfoxWorldWire.JsonCursor(missingPreset.ToJsonString()).ReadDocument()) != null,
            "missing ambience preset rejected");
        return digest.ToString();
    }

    static string RunCamera(JsonElement wetRoot)
    {
        var digest = new StringBuilder();
        using var viewDoc = JsonDocument.Parse(File.ReadAllText("view.json"));
        float expectedFov = viewDoc.RootElement.GetProperty("fov").GetSingle();
        byte[] glb = File.ReadAllBytes("raw/camera.glb");
        var fromGlb = ResolvedCamera.FromGlb(glb);
        Check(Near(fromGlb.fov, expectedFov, 1e-4) && fromGlb.preset == "portrait_subject"
            && fromGlb.exposure != null && Near(fromGlb.exposure.targetEv, fromGlb.exposure.exposureEv + fromGlb.exposure.evCompensation, 1e-6),
            "ResolvedCamera.FromGlb mismatch");
        digest.Append(fromGlb.preset).Append(':').Append(FormatDouble(fromGlb.fov)).Append(';');

        var cases = wetRoot.GetProperty("cameraCases");
        int validCount = 0;
        foreach (var valid in cases.GetProperty("valid").EnumerateArray())
        {
            var cam = ResolvedCamera.Parse(valid.GetRawText());
            Check(cam != null && cam.fov >= 15f && cam.fov <= 110f, "valid camera parsed");
            validCount++;
        }
        Check(validCount > 0, "expected valid camera cases");
        foreach (var bad in cases.GetProperty("invalid").EnumerateArray())
        {
            string field = bad.GetProperty("field").GetString();
            string json = bad.GetProperty("record").GetRawText();
            ExpectThrows<FormatException>(() => ResolvedCamera.Parse(json), $"camera accepted invalid {field}");
        }
        ExpectThrows<FormatException>(() => ResolvedCamera.Parse("{}"), "camera accepted empty object");
        ExpectThrows<FormatException>(() => ResolvedCamera.FromGlb(null), "camera accepted null GLB");
        ExpectThrows<FormatException>(() => ResolvedCamera.FromGlb(new byte[8]), "camera accepted truncated GLB");
        ExpectThrows<FormatException>(() => ResolvedCamera.FromGlb(File.ReadAllBytes("raw/chunk.glb")),
            "camera accepted GLB without extras.ashfox.camera");
        digest.Append(validCount);
        return digest.ToString();
    }

    static string RunAmbientAndPopulation(JsonElement wetRoot)
    {
        var digest = new StringBuilder();
        var presets = JsonUtility.FromJson<WorldAmbientPresets>(wetRoot.GetProperty("presets").GetRawText());
        var customDoc = (Dictionary<string, object>)new AshfoxWorldWire.JsonCursor(
            "{\"worldState\":{\"life\":{\"ambientPresets\":{\"custom_mist\":{\"spawnRate\":8,\"lifetime\":2,\"sizeStart\":0.2,\"sizeEnd\":0.5,\"colorStart\":\"#ffffff\",\"colorEnd\":\"#88aaff\",\"alphaStart\":0.5,\"alphaEnd\":0.0,\"blend\":\"alpha\",\"buoyancy\":0.1,\"drag\":0.2,\"windCoupling\":0.4,\"curlStrength\":0.3,\"lit\":true,\"emissiveGain\":0.1,\"softFade\":0.5,\"sprite\":\"puff\",\"initSpeedY\":0.2,\"spreadSpeed\":0.1,\"condition\":\"rain\"}}}}}").ReadDocument();
        presets.Bind(customDoc);
        var customRule = presets.Resolve("custom_mist");
        Check(customRule.weather == "rain" && Near(customRule.vertical, 0.2), "custom ambient preset bound");
        foreach (var id in new[] { "hearth_flame", "ember", "chimney_smoke", "firefly", "sun_dust", "leaf_fall", "petal_fall", "fountain_mist", "shore_mist", "splash", "rain", "snow", "ash" })
            Check(presets.Resolve(id).preset != null, $"standard preset {id} resolved");
        ExpectThrows<FormatException>(() => presets.Resolve("unknown_preset"), "unknown ambient preset rejected");

        var pointRule = presets.Resolve("hearth_flame");
        var boxRule = presets.Resolve("firefly");
        var pointEmitter = new WorldAmbientEmitter { preset = "hearth_flame", shape = "point", position = new[] { 1f, 2f, 3f }, rateScale = 1f, radius = 0.5f, stageMask = 15, seed = "hearth" };
        var boxEmitter = new WorldAmbientEmitter { preset = "firefly", shape = "box", min = new[] { 0f, 0f, 0f }, max = new[] { 8f, 4f, 8f }, rateScale = 1f, stageMask = 15, seed = "garden" };
        var hugeEmitter = new WorldAmbientEmitter { preset = "firefly", shape = "surface", min = new[] { -100f, 0f, -100f }, max = new[] { 100f, 1f, 100f }, rateScale = 50f, stageMask = 15, seed = "meadow" };
        var rows = new List<AmbientRow>
        {
            new AmbientRow(pointRule, pointEmitter, 0),
            new AmbientRow(boxRule, boxEmitter, 1),
            new AmbientRow(boxRule, hugeEmitter, 2),
        };
        Check(rows[0].count >= 1 && rows[0].count <= AshfoxSdkTuning.WORLD_AMBIENT_TUNING.pointParticleCap, "point emitter count capped");
        Check(rows[2].count == AshfoxSdkTuning.WORLD_AMBIENT_TUNING.volumeParticleCap, "volume emitter count capped");
        var tree = new AmbientTree(new List<AmbientRow>(rows), 0, rows.Count);
        Check(tree.left != null && tree.right != null && tree.bounds.size.x >= 200f, "AmbientTree encapsulates rows");

        var srcA = new ParticleSource(pointRule, rows[0].bounds, "hearth", 0);
        var srcB = new ParticleSource(pointRule, rows[0].bounds, "hearth", 0);
        var srcC = new ParticleSource(pointRule, rows[0].bounds, "other", 0);
        Check(srcA.origin.w == srcB.origin.w && srcA.origin.w != srcC.origin.w, "ParticleSource FNV-1a seed hash deterministic");
        ExpectThrows<FormatException>(() =>
        {
            var bad = new WorldAmbientPreset { colorStart = "not-a-color", colorEnd = "#ffffff", blend = "blend", sprite = "puff" };
            _ = new ParticleSource(new AmbientRule(bad, 0f, 0f, ""), rows[0].bounds, "bad", 0);
        }, "ParticleSource rejects invalid hex color");
        ExpectThrows<FormatException>(() => AmbientRow.Bucket(new WorldAmbientPreset { sprite = "bad", blend = "blend" }),
            "AmbientRow.Bucket rejects unknown sprite");

        foreach (var tierName in new[] { "mobile", "balanced", "high", "ultra" })
        {
            var tier = AshfoxSdkTuning.Quality(tierName);
            Check(tier.ambientParticlesMax > 0 && tier.ambientDrawCallsMax > 0, $"tier {tierName} budgets");
            digest.Append(tier.ambientParticlesMax).Append(',');
        }
        ExpectThrows<ArgumentOutOfRangeException>(() => AshfoxSdkTuning.Quality("invalid"), "reject unknown quality tier");

        // WorldManifest wire rejections for malformed weatherPresets & open ambientEmitters.
        var badWeather = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
        badWeather["worldState"]["weatherPresets"] = JsonNode.Parse("[{\"preset\":\"hail\",\"precipKind\":\"hail\",\"precipPreset\":\"rain\",\"precipIntensity\":1}]");
        string weatherErr = AshfoxWorldWire.ManifestError(badWeather.ToJsonString());
        Check(weatherErr != null && weatherErr.Contains("precipKind"), $"reject invalid precipKind: {weatherErr}");
        var badEmitter = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
        var fireflyPreset = JsonNode.Parse(wetRoot.GetProperty("presets").GetProperty("firefly").GetRawText());
        var emitterRow = JsonNode.Parse("{\"shape\":\"point\",\"preset\":\"firefly\",\"position\":[0,0,0],\"rateScale\":1,\"stageMask\":15,\"seed\":\"s\"}").AsObject();
        badEmitter["worldState"]["life"] = new JsonObject
        {
            ["residentModels"] = new JsonArray(),
            ["ambientPresets"] = new JsonObject { ["firefly"] = fireflyPreset },
            ["ambientEmitters"] = new JsonArray(emitterRow),
        };
        Check(AshfoxWorldWire.ManifestError(badEmitter.ToJsonString()) == null, "valid ambientEmitter accepted");
        emitterRow["invalid"] = 1;
        string emitterErr = AshfoxWorldWire.ManifestError(badEmitter.ToJsonString());
        Check(emitterErr != null && emitterErr.Contains("invalid"), $"reject open ambientEmitter: {emitterErr}");

        // Life population sidecars & strict schema rejection.
        var life = JsonUtility.FromJson<AshfoxWorldLife>(File.ReadAllText("population.json"));
        var models = AshfoxLifeModel.Load(life, ".");
        Check(models.Count == 5 && models["wagon"].Bat == null
            && models["elk"].Clips.ContainsKey("browse") && models["miner"].Clips.ContainsKey("work")
            && models["swift"].Clips.ContainsKey("glide") && models["swift"].Clips.ContainsKey("flap")
            && models["tern"].Clips.ContainsKey("glide") && models["tern"].Clips.ContainsKey("flap"),
            "Resolved population sidecars");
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
            ExpectThrows<InvalidDataException>(
                () => AshfoxLifeModel.Load(JsonUtility.FromJson<AshfoxWorldLife>(invalid), "."),
                "Accepted retired life record");
        }
        digest.Append(rows[0].count).Append(':').Append(FormatDouble(srcA.origin.w)).Append(':').Append(models.Count);
        return digest.ToString();
    }

    static string RunCrowdBat(JsonElement wetRoot)
    {
        int maxAxis = (int)AshfoxGameWire.Limit("crowdBatMaxAxis");
        int texelsPerBone = (int)AshfoxGameWire.Limit("crowdBatTexelsPerBone");
        int bytesPerTexel = (int)AshfoxGameWire.Limit("crowdBatBytesPerTexel");
        int maxBytes = (int)AshfoxGameWire.Limit("crowdBatMaxBytes");
        int batVer = (int)AshfoxGameWire.Limit("crowdBatVersion");
        void ResetTex()
        {
            Texture2D.CreatedCount = 0;
            Texture2D.RawUploadCount = 0;
            Texture2D.ApplyCount = 0;
            Texture2D.LastRawBytesLength = -1;
        }
        void CheckRejected(Action call, string label)
        {
            ResetTex();
            ExpectThrows<ArgumentException>(call, label);
            Check(Texture2D.CreatedCount == 0 && Texture2D.RawUploadCount == 0 && Texture2D.ApplyCount == 0,
                label + " must not allocate or upload Texture2D");
        }

        // Valid aligned control (width 3, height 1, 24 bytes).
        ResetTex();
        int validLen = texelsPerBone * bytesPerTexel;
        var validTex = AshfoxRuntime.LoadBatTexture(new byte[validLen], texelsPerBone, 1);
        Check(validTex != null && validTex.width == texelsPerBone && validTex.height == 1
            && validTex.format == TextureFormat.RGBAHalf && validTex.filterMode == FilterMode.Point
            && validTex.wrapMode == TextureWrapMode.Clamp
            && Texture2D.CreatedCount == 1 && Texture2D.RawUploadCount == 1
            && Texture2D.ApplyCount == 1 && Texture2D.LastRawBytesLength == validLen,
            "valid aligned BAT texture uploaded");

        // Invalid raw BAT layouts must fail before constructing Texture2D or allocating large buffers.
        int alignedMaxW = maxAxis - (maxAxis % texelsPerBone);
        int overBytesH = (int)((long)maxBytes / (3072L * bytesPerTexel)) + 1;
        var invalidCases = new (string label, byte[] bytes, int w, int h)[]
        {
            ("misaligned byte-exact 4x1", new byte[4 * bytesPerTexel], texelsPerBone + 1, 1),
            ("null bytes", null, texelsPerBone, 1),
            ("truncated", new byte[validLen - 1], texelsPerBone, 1),
            ("extra byte", new byte[validLen + 1], texelsPerBone, 1),
            ("zero width", Array.Empty<byte>(), 0, 1),
            ("zero height", Array.Empty<byte>(), texelsPerBone, 0),
            ("negative width", new byte[validLen], -texelsPerBone, 1),
            ("negative height", new byte[validLen], texelsPerBone, -1),
            ("width over maxAxis", new byte[1], maxAxis + texelsPerBone, 1),
            ("height over maxAxis", new byte[1], texelsPerBone, maxAxis + 1),
            ("area overflows int32 and exceeds maxBytes", new byte[1], alignedMaxW, maxAxis),
            ("exact byte budget exceeded", new byte[1], 3072, overBytesH),
        };
        foreach (var (label, bytes, w, h) in invalidCases)
            CheckRejected(() => AshfoxRuntime.LoadBatTexture(bytes, w, h), "LoadBatTexture rejected " + label);

        // Crowd playback and caller-owned vs owned GPU texture disposal.
        var runtime = new AshfoxRuntime();
        var world = runtime.LoadWorldFromJson(wetRoot.GetProperty("manifest").GetRawText());
        // Standalone clip JSON remains valid without a texture height until binding.
        var clips = AshfoxRuntime.ParseBatClipsJson(
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"idle\":{{\"id\":0,\"startRow\":0,\"frameCount\":2,\"durationSeconds\":1,\"loop\":\"loop\"}},\"walk\":{{\"id\":1,\"startRow\":2,\"frameCount\":3,\"durationSeconds\":0.5,\"loop\":\"loop\"}}}}}}");
        foreach (var badJson in new[]
        {
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":-1,\"frameCount\":1}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":1.5,\"frameCount\":1}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":\"0\",\"frameCount\":1}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"frameCount\":1}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":0,\"frameCount\":0}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":0,\"frameCount\":-2}}}}}}",
            $"{{\"schemaVersion\":{batVer},\"clips\":{{\"bad\":{{\"id\":0,\"startRow\":0,\"frameCount\":1.5}}}}}}",
        })
            ExpectThrows<FormatException>(() => AshfoxRuntime.ParseBatClipsJson(badJson), "ParseBatClipsJson rejected " + badJson);

        var mesh = new Mesh { bounds = new Bounds(Vector3.zero, Vector3.one) };
        var mat = new Material((Shader)null);
        const int crowdHeight = 5;
        int crowdLen = validLen * crowdHeight;

        CheckRejected(() => runtime.CreateCrowd("npc", mesh, mat, new byte[4 * crowdHeight * bytesPerTexel], texelsPerBone + 1, crowdHeight, world, clips),
            "CreateCrowd rejected misaligned byte-exact 4x5");
        CheckRejected(() => runtime.CreateCrowd("npc", mesh, mat, new byte[validLen], texelsPerBone, 1, world, clips),
            "CreateCrowd byte overload rejected 1-row texture for 5-row clips");
        UnityEngine.Object.Destroyed.Clear();
        CheckRejected(() => runtime.CreateCrowd("npc", mesh, mat, validTex, world, clips),
            "CreateCrowd texture overload rejected 1-row texture for 5-row clips");
        CheckRejected(() => runtime.CreateCrowd("npc", mesh, mat, (Texture2D)null, world, clips),
            "CreateCrowd rejected null borrowed texture with clips");
        Check(runtime.CrowdDrawCalls == 0 && !mat.enableInstancing && !UnityEngine.Object.Destroyed.Contains(validTex),
            "rejected CreateCrowd must not register, mutate material, or destroy borrowed texture");

        ResetTex();
        var ownedBatch = runtime.CreateCrowd("npc", mesh, mat, new byte[crowdLen], texelsPerBone, crowdHeight, world, clips);
        Check(Texture2D.CreatedCount == 1 && Texture2D.RawUploadCount == 1 && Texture2D.ApplyCount == 1
            && Texture2D.LastRawBytesLength == crowdLen,
            "CreateCrowd byte-array overload uploaded valid 5-row BAT texture");
        int id = ownedBatch.Add(Matrix4x4.identity, "idle");
        Check(id == 0 && ownedBatch.Count == 1 && runtime.CrowdDrawCalls == 1, "owned crowd instance added");
        Check(ownedBatch.Play(id, "walk", true, 0.25f, 1.5f) && !ownedBatch.Play(id, "missing"), "crowd clip playback");
        ownedBatch.Update(0.5f);
        Graphics.DrawMeshInstancedCount = 0;
        ownedBatch.Render();
        var ownedTex = Graphics.LastBlock.Textures["_AshfoxBatTex"];
        var walkClip = Graphics.LastBlock.VectorArrays["_AshfoxBatClip"][0];
        var walkState = Graphics.LastBlock.VectorArrays["_AshfoxBatState"][0];
        Check(Graphics.DrawMeshInstancedCount == 1 && ownedTex is Texture2D && ownedTex.height == crowdHeight
            && Near(Graphics.LastBlock.Floats["_AshfoxBatTime"], 0.5, 1e-5)
            && Near(walkClip.x, 2, 1e-5) && Near(walkClip.y, 3, 1e-5)
            && Near(walkClip.z, 0.5, 1e-5) && Near(walkClip.w, 1, 1e-5)
            && Near(walkState.x, -0.25, 1e-5) && Near(walkState.y, 1.5, 1e-5),
            "crowd render bound BAT texture and clip state");

        // Exact end succeeds; invalid DefineClip rejects without mutating state; caller mutation does not leak.
        var mutable = new AshfoxCrowdClip("idle", 0, 4, 1, 2f, false);
        ownedBatch.DefineClip(mutable);
        mutable.StartRow = 99;
        mutable.FrameCount = 0;
        foreach (var bad in new[]
        {
            new AshfoxCrowdClip("idle", 0, 3, 3, 1f, true),
            new AshfoxCrowdClip("idle", 0, 5, 1, 1f, true),
            new AshfoxCrowdClip("idle", 0, -1, 1, 1f, true),
            new AshfoxCrowdClip("idle", 0, 0, 0, 1f, true),
            new AshfoxCrowdClip("idle", 0, 0, int.MaxValue, 1f, true),
            new AshfoxCrowdClip("", 0, 0, 1, 1f, true),
        })
            ExpectThrows<ArgumentException>(() => ownedBatch.DefineClip(bad), "DefineClip rejected invalid range " + bad.StartRow + "+" + bad.FrameCount);
        Check(ownedBatch.Play(id, "idle"), "play retained exact-end clip after failed replacements");
        ownedBatch.Render();
        var idleClip = Graphics.LastBlock.VectorArrays["_AshfoxBatClip"][0];
        Check(Near(idleClip.x, 4, 1e-5) && Near(idleClip.y, 1, 1e-5) && Near(idleClip.z, 2, 1e-5),
            "failed DefineClip and caller mutation did not alter stored clip");

        UnityEngine.Object.Destroyed.Clear();
        ownedBatch.Dispose();
        Check(runtime.CrowdDrawCalls == 0 && UnityEngine.Object.Destroyed.Contains(ownedTex),
            "owned crowd disposal destroys allocated BAT texture");

        ResetTex();
        var crowdTex = AshfoxRuntime.LoadBatTexture(new byte[crowdLen], texelsPerBone, crowdHeight);
        var borrowedClips = new Dictionary<string, AshfoxCrowdClip> { ["idle"] = new AshfoxCrowdClip("idle", 0, 0, 2, 1f, true) };
        var borrowedBatch = runtime.CreateCrowd("npc", mesh, mat, crowdTex, world, borrowedClips);
        borrowedClips["idle"].StartRow = 99;
        Check(borrowedBatch.Add(Matrix4x4.identity) == 0 && runtime.CrowdDrawCalls == 1, "borrowed crowd instance added");
        borrowedBatch.Render();
        var borrowedClip = Graphics.LastBlock.VectorArrays["_AshfoxBatClip"][0];
        Check(Near(borrowedClip.x, 0, 1e-5) && Near(borrowedClip.y, 2, 1e-5),
            "caller mutation after borrowed CreateCrowd did not affect playback");
        UnityEngine.Object.Destroyed.Clear();
        borrowedBatch.Dispose();
        Check(runtime.CrowdDrawCalls == 0 && !UnityEngine.Object.Destroyed.Contains(crowdTex),
            "borrowed crowd disposal keeps caller-owned BAT texture");
        world.Dispose();
        runtime.DisposeWorlds();
        return $"{validLen}:{invalidCases.Length}:{ownedBatch.Count}:{borrowedBatch.Count}";
    }

    static string RunZoneSpawnPoints(JsonElement wetRoot)
    {
        static bool SameVec3(Vector3 a, Vector3 b) =>
            Near(a.x, b.x, 1e-5) && Near(a.y, b.y, 1e-5) && Near(a.z, b.z, 1e-5);
        static JsonObject Encounter(string model) => new()
        {
            ["cooldown"] = 30,
            ["maxActive"] = 4,
            ["entries"] = new JsonArray(new JsonObject
            {
                ["model"] = model,
                ["weight"] = 1,
                ["countMin"] = 1,
                ["countMax"] = 1,
                ["time"] = "any",
                ["crowd"] = 0,
            }),
        };
        static JsonObject Zone(string name, string model, JsonNode spawnPoints, bool spawnsFirst, bool includeSpawns)
        {
            var z = new JsonObject();
            if (spawnsFirst && includeSpawns) z["spawnPoints"] = spawnPoints;
            z["name"] = name;
            z["kind"] = "wild";
            z["bounds"] = new JsonObject { ["minX"] = -10, ["minZ"] = -10, ["maxX"] = 10, ["maxZ"] = 10 };
            z["danger"] = 1;
            z["encounter"] = Encounter(model);
            if (!spawnsFirst && includeSpawns) z["spawnPoints"] = spawnPoints;
            return z;
        }
        string WithZones(JsonArray zones, bool pretty = false)
        {
            var doc = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
            doc["zones"] = zones;
            return pretty ? doc.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) : doc.ToJsonString();
        }
        JsonArray TwoZones(bool spawnsFirst) => new(
            Zone("zone_a", "slime", new JsonArray(new JsonArray(2, 3, 4), new JsonArray(6, 7, 8)), spawnsFirst, true),
            Zone("zone_b", "wolf", new JsonArray(new JsonArray(10, 11, 12)), false, true));

        var runtime = new AshfoxRuntime();
        string compactJson = WithZones(TwoZones(false));
        string prettyJson = WithZones(TwoZones(false), pretty: true);
        string reorderedJson = WithZones(TwoZones(true));
        string escapedJson = compactJson.Replace("\"name\":\"zone_a\"", "\"name\":\"zone\\\"a\"");
        Check(prettyJson.Contains("\"zones\": ["), "pretty JSON must contain space after zones colon");
        Check(reorderedJson.IndexOf("\"spawnPoints\":[", StringComparison.Ordinal) < reorderedJson.IndexOf("\"name\":\"zone_a\"", StringComparison.Ordinal),
            "reordered JSON must place spawnPoints before name");
        Check(escapedJson != compactJson, "escaped zone name variant must differ");

        var expA42 = new Vector3(-2f, 3f, 4f);
        var expA1 = new Vector3(-6f, 7f, 8f);
        var expB = new Vector3(-10f, 11f, 12f);

        void CheckPair(string label, string json, string zoneAName)
        {
            var world = runtime.LoadWorldFromJson(json);
            Check(world.Manifest.zones.Length == 2
                && world.Manifest.zones[0].spawnPoints.Count == 2
                && SameVec3(world.Manifest.zones[0].spawnPoints[0], expA42)
                && SameVec3(world.Manifest.zones[0].spawnPoints[1], expA1)
                && world.Manifest.zones[1].spawnPoints.Count == 1
                && SameVec3(world.Manifest.zones[1].spawnPoints[0], expB),
                label + " ordered Unity spawn points");
            var a42 = world.RollEncounter(zoneAName, 42);
            var a1 = world.RollEncounter(zoneAName, 1);
            var b42 = world.RollEncounter("zone_b", 42);
            Check(a42 != null && a42.model == "slime" && a42.count == 1 && SameVec3(a42.position, expA42),
                label + " zone A seed 42");
            Check(a1 != null && a1.model == "slime" && a1.count == 1 && SameVec3(a1.position, expA1),
                label + " zone A seed 1");
            Check(b42 != null && b42.model == "wolf" && b42.count == 1 && SameVec3(b42.position, expB),
                label + " zone B seed 42");
            world.Dispose();
        }

        CheckPair("compact", compactJson, "zone_a");
        CheckPair("pretty", prettyJson, "zone_a");
        CheckPair("reordered", reorderedJson, "zone_a");
        CheckPair("escaped", escapedJson, "zone\"a");

        foreach (var (label, first) in new[] {
            ("empty", Zone("zone_a", "slime", new JsonArray(), false, true)),
            ("absent", Zone("zone_a", "slime", null, false, false)),
        })
        {
            var world = runtime.LoadWorldFromJson(WithZones(new JsonArray(
                first,
                Zone("zone_b", "wolf", new JsonArray(new JsonArray(10, 11, 12)), false, true))));
            Check(world.Manifest.zones[0].spawnPoints.Count == 0
                && world.RollEncounter("zone_a", 42) == null,
                label + " first zone must not borrow second zone spawn points");
            var b = world.RollEncounter("zone_b", 42);
            Check(b != null && SameVec3(b.position, expB), label + " second zone keeps own spawn point");
            world.Dispose();
        }

        foreach (var bad in new[] {
            "[[1,2]]",
            "[[1,2,3,4]]",
            "[[1,\"2\",3]]",
            "[1,2,3]",
            "\"bad\"",
            "null",
            "[[1e40,0,0]]",
        })
        {
            string badJson = WithZones(new JsonArray(Zone("zone_a", "slime", JsonNode.Parse(bad), false, true)));
            ExpectThrows<FormatException>(() => runtime.LoadWorldFromJson(badJson),
                "LoadWorldFromJson must reject malformed spawnPoints " + bad);
        }

        runtime.DisposeWorlds();
        return $"{FormatDouble(expA42.x)},{FormatDouble(expA1.x)},{FormatDouble(expB.x)}";
    }

    static string RunWaterUnload(JsonElement wetRoot)
    {
        var runtime = new AshfoxRuntime();
        var world = runtime.LoadWorldFromJson(wetRoot.GetProperty("manifest").GetRawText());
        const System.Reflection.BindingFlags Priv = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
        var t = typeof(AshfoxWorldHandle);
        var ensure = t.GetMethod("EnsureWaterGrid", Priv);
        ensure.Invoke(world, null);
        var mark = t.GetMethod("MarkWaterCell", Priv);
        var rebuildShore = t.GetMethod("RebuildShoreMapTexture", Priv);
        mark.Invoke(world, new object[] { 8, 8, 8f });
        rebuildShore.Invoke(world, null);
        var staleTex = (Texture2D)t.GetField("_shoreTex", Priv).GetValue(world);
        Check(staleTex != null && Near(world.ResolveWaterYAt(Vector3.zero), 8f, 1e-5), "stamped water height 8");
        t.GetField("_waterPlaneY", Priv).SetValue(world, 8f);
        var recType = t.GetNestedType("AshfoxChunkRecord", System.Reflection.BindingFlags.NonPublic);
        var rec = Activator.CreateInstance(recType, true);
        var dummy = new MeshRenderer();
        recType.GetField("water").SetValue(rec, new List<Renderer> { dummy });
        ((List<Renderer>)t.GetField("_waterRenderers", Priv).GetValue(world)).Add(dummy);
        ((System.Collections.IDictionary)t.GetField("_chunks", Priv).GetValue(world))[(0, 0)] = rec;
        UnityEngine.Object.Destroyed.Clear();
        Check(world.UnloadChunk(0, 0) && !world.UnloadChunk(0, 0), "Unity UnloadChunk idempotent");
        var range = (Vector4)t.GetField("_shoreRange", Priv).GetValue(world);
        var bounds = (Vector4)t.GetField("_shoreBounds", Priv).GetValue(world);
        Check(UnityEngine.Object.Destroyed.Contains(staleTex) && t.GetField("_shoreTex", Priv).GetValue(world) == null, "Unity final unload destroys shoreTex");
        Check(!(bool)t.GetField("_hasWaterGridData", Priv).GetValue(world) && Near((float)t.GetField("_waterPlaneY", Priv).GetValue(world), 0f, 1e-5) && range.z == 0f && bounds.z == 0f, "Unity final unload resets grid and shore");
        Check(Near(world.ResolveWaterYAt(Vector3.zero), 0f, 1e-5) && world.UpdateUnderwaterOptics(null) == 0f, "Unity final unload drops stale height");
        ensure.Invoke(world, null);
        mark.Invoke(world, new object[] { 8, 8, 2f });
        rebuildShore.Invoke(world, null);
        Check(Near(world.ResolveWaterYAt(Vector3.zero), 2f, 1e-5), "Unity lower replacement replaces max");
        t.GetMethod("RebuildWaterGrid", Priv).Invoke(world, null);
        Check(!(bool)t.GetField("_hasWaterGridData", Priv).GetValue(world) && Near(world.ResolveWaterYAt(Vector3.zero), 0f, 1e-5), "Unity RebuildWaterGrid clears unstamped cell");
        var pDoc = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
        string MkP(string id, string r) => $"{{\"preset\":\"{id}\",\"climates\":[\"temperate\"],\"fogMultiplier\":1,\"windSpeed\":1,\"precipKind\":\"rain\",\"precipIntensity\":1{r}}}";
        string Rb(string p) => $",\"response\":{{\"wetness\":1,\"cloud\":1,\"rain\":1,{p}\"rippleRate\":1,\"impact\":null}}";
        pDoc["worldState"]["weatherPresets"] = JsonNode.Parse($"[{MkP("p_dry", Rb("\"puddleLevel\":0,"))},{MkP("p_high", Rb("\"puddleLevel\":0.8,"))},{MkP("p_omit", Rb(""))},{MkP("rain", "")}]");
        string pJson = pDoc.ToJsonString();
        foreach (var seq in new[] { new[] { ("p_dry", 120f, 0.0) }, new[] { ("p_omit", 120f, 0.6389423960552447) }, new[] { ("rain", 240f, 0.8210591040563714) }, new[] { ("p_high", 120f, 0.6917317734107099), ("p_dry", 60f, 0.5387212468076324), ("p_omit", 60f, 0.7354740766665852) } })
        {
            var pw = runtime.LoadWorldFromJson(pJson);
            foreach (var (id, dt, exp) in seq) { pw.SetWeather(id); Check(Near(pw.UpdateWetness(dt).puddleCoverage, exp, 1e-4), "puddle " + id); }
            pw.Dispose();
        }
        // #3088: retained disposed world releases terrain variant refs, caches, and borrowed camera.
        object F(object o, string n) => o.GetType().GetField(n, Priv).GetValue(o);
        void S(object o, string n, object v) => o.GetType().GetField(n, Priv).SetValue(o, v);
        var getVars = t.GetMethod("GetOrCreateTerrainVariants", Priv);
        var updateVars = t.GetMethod("UpdateTerrainVariants", Priv);
        var entryType = t.GetNestedType("TerrainSurfaceEntry", System.Reflection.BindingFlags.NonPublic);
        var live = runtime.LoadWorldFromJson(wetRoot.GetProperty("manifest").GetRawText());
        var cam = new Camera { pixelHeight = 720, projectionMatrix = new Matrix4x4 { m11 = 1.732f } };
        cam.transform.position = Vector3.zero;
        var src = new Material((Shader)null) { name = "world_terrain" };
        (Material[] mats, MeshRenderer mr) Mount(AshfoxWorldHandle w)
        {
            var set = getVars.Invoke(w, new object[] { "terrain|lod0|skyexp:0", src, false, null });
            var mats = new[] { (Material)F(set, "near"), (Material)F(set, "mid"), (Material)F(set, "far") };
            var mr = new MeshRenderer { bounds = new Bounds(Vector3.zero, Vector3.one) };
            var e = Activator.CreateInstance(entryType, true);
            foreach (var (k, v) in new (string, object)[] { ("renderer", mr), ("variants", set), ("slotBuffer", new[] { mats[2] }), ("referencedLayers", new[] { 0 }), ("borderLayers", new[] { -1 }), ("localDepths", new[] { 0.03f }), ("maxRelief", 0.03f), ("reliefValid", true) }) S(e, k, v);
            ((System.Collections.IList)F(w, "_terrainSurfaces")).Add(e);
            ((List<Vector2>)F(w, "_uv2Scratch")).Add(Vector2.zero);
            S(w, "_terrainDepthsBuf", new[] { 0.03f });
            updateVars.Invoke(w, new object[] { cam });
            return (mats, mr);
        }
        var a = Mount(world); var b = Mount(live);
        var setsA = (System.Collections.IDictionary)F(world, "_terrainVariantSets");
        var surfsA = (System.Collections.IList)F(world, "_terrainSurfaces");
        var matsA = (HashSet<Material>)F(world, "_terrainArrayMatSet");
        var uv2A = (List<Vector2>)F(world, "_uv2Scratch");
        Check(setsA.Count == 1 && surfsA.Count == 1 && matsA.Count == 3 && uv2A.Count == 1 && F(world, "_terrainDepthsBuf") != null && ReferenceEquals(F(world, "_lastTerrainCam"), cam) && ReferenceEquals(a.mr.sharedMaterials[0], a.mats[0]), "Unity terrain variants baseline");
        UnityEngine.Object.Destroyed.Clear();
        world.Dispose(); world.Dispose();
        t.GetMethod("RecomputeTerrainReliefDepths", Priv).Invoke(world, null);
        updateVars.Invoke(live, new object[] { cam });
        Check(setsA.Count == 0 && surfsA.Count == 0 && matsA.Count == 0 && uv2A.Count == 0 && F(world, "_terrainDepthsBuf") == null && F(world, "_lastTerrainCam") == null && a.mats.All(m => UnityEngine.Object.Destroyed.Count(o => ReferenceEquals(o, m)) == 1) && !UnityEngine.Object.Destroyed.Contains(cam) && ((System.Collections.IDictionary)F(live, "_terrainVariantSets")).Count == 1 && ((System.Collections.IList)F(live, "_terrainSurfaces")).Count == 1 && ReferenceEquals(F(live, "_lastTerrainCam"), cam) && ReferenceEquals(b.mr.sharedMaterials[0], b.mats[0]) && !b.mats.Any(m => UnityEngine.Object.Destroyed.Contains(m)), "Unity double dispose clears terrain caches and keeps camera and live world");
        live.Dispose();
        runtime.DisposeWorlds();
        return $"{staleTex.width}:{range.z}";
    }

    static string RunVoxelGi(JsonElement wetRoot)
    {
        var runtime = new AshfoxRuntime();
        var noGiDoc = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
        foreach (var c in noGiDoc["chunks"].AsArray())
            if (c is JsonObject co) { co.Remove("giBinPath"); co.Remove("giBrickCount"); co.Remove("voxelGi"); }
        var noGi = runtime.LoadWorldFromJson(noGiDoc.ToJsonString(), "", "high");
        noGi.RegisterChunk(0, 0, null); Check(noGi.ActiveGiBrickCount == 0 && noGi.Manifest.chunks[0].voxelGi == null, "no-GI valid"); noGi.Dispose();
        var doc = JsonNode.Parse(wetRoot.GetProperty("manifest").GetRawText()).AsObject();
        doc["chunks"][0]["giBinPath"] = "chunks/c_0_0.gi.bin"; doc["chunks"][0]["giBrickCount"] = 8;
        var b = new byte[28 + 8 * 72048];
        b[0] = 65; b[1] = 71; b[2] = 73; b[3] = 66; b[4] = 1; b[6] = 8; b[8] = 1; b[10] = 10; b[12] = 1; b[24] = 8;
        for (int k = 0; k < 8; k++)
        {
            int o = 28 + k * 72048;
            BitConverter.GetBytes(k).CopyTo(b, o + 4); BitConverter.GetBytes(1f).CopyTo(b, o + 12);
            BitConverter.GetBytes(8f).CopyTo(b, o + 28); BitConverter.GetBytes(8f).CopyTo(b, o + 32); BitConverter.GetBytes(8f).CopyTo(b, o + 36);
            b[o + 40] = 1; b[o + 41] = 1; BitConverter.GetBytes((uint)1000).CopyTo(b, o + 44);
            for (int c = 0; c < 1000; c++) { BitConverter.GetBytes(0.75f).CopyTo(b, o + 8048 + c * 4); BitConverter.GetBytes(0.5f).CopyTo(b, o + 24048 + c * 16); }
        }
        var w = runtime.LoadWorldFromJson(doc.ToJsonString(), "missing_gi", "high");
        w.RegisterChunk(0, 0, null, giBin: b);
        var s = w.VoxelGi.EvalIndirect(0, 3, 0, 1, 1, 1, Vector3.up);
        Check(w.ActiveGiBrickCount == 8 && s.Valid && s.R > 0.3f && Near(s.SkyVisibility, 0.75, 1e-4), "GI 8 bricks & vectors");
        var badM = (byte[])b.Clone(); badM[0] = 0; var badN = (byte[])b.Clone(); BitConverter.GetBytes(float.NaN).CopyTo(badN, 76);
        var stale = w.BeginChunkGiGeneration(0, 0);
        Check(w.UnloadChunk(0, 0) && w.ActiveGiBrickCount == 0 && !w.ApplyChunkGi(0, 0, b, stale), "GI evict/stale");
        ExpectThrows<InvalidDataException>(() => w.RegisterChunk(0, 0, null, giBin: badM), "GI bad magic");
        ExpectThrows<InvalidDataException>(() => w.RegisterChunk(0, 0, null, giBin: badN), "GI NaN");
        ExpectThrows<InvalidDataException>(() => w.RegisterChunk(0, 0, null), "GI missing");
        var emptyBase = runtime.LoadWorldFromJson(doc.ToJsonString(), "", "high");
        var badGo = new GameObject("gi_bad"); UnityEngine.Object.Destroyed.Clear();
        ExpectThrows<InvalidDataException>(() => emptyBase.RegisterChunk(0, 0, badGo), "GI missing empty baseDir");
        Check(UnityEngine.Object.Destroyed.Contains(badGo), "GI failure destroys chunkGo");
        emptyBase.Dispose();
        Check(Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.ValidateChunkMeta(0, 0, "../x.gi.bin", false, -1, false, 0, 0, 0, 0f, null, null, 0, 0) != null, "GI path");
        w.RegisterChunk(0, 0, null, giBin: b); Check(w.ActiveGiBrickCount == 8, "GI reload 8");
        w.SetQuality("mobile"); Check(w.VoxelGi == null && w.ActiveGiBrickCount == 0, "GI mobile off");
        w.SetQuality("balanced"); Check(w.VoxelGi != null && w.VoxelGi.Tier == "balanced" && w.ActiveGiBrickCount == 8, "GI mobile replay");
        var ext = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi("ultra"); w.RegisterVoxelGi(ext);
        Check(ReferenceEquals(w.VoxelGi, ext) && w.ActiveGiBrickCount == 8, "GI late attach");
        w.Dispose(); w.Dispose();
        Check(w.VoxelGi == null && w.ActiveGiBrickCount == 0 && ext.ActiveBrickCount == 8, "GI dispose keeps borrowed");
        // #3126: zero-publication producer attach/replace and Unity global ownership.
        const System.Reflection.BindingFlags Priv = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
        const System.Reflection.BindingFlags SPriv = System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic;
        var wt = typeof(AshfoxWorldHandle);
        var giActiveF = wt.GetField("_giActive", Priv); var giKeysF = wt.GetField("_giBrickKeys", Priv); var giOwnerF = wt.GetField("s_giGlobalOwner", SPriv);
        bool OwnsGi(AshfoxWorldHandle target) => giOwnerF.GetValue(null) is WeakReference<AshfoxWorldHandle> wr && wr.TryGetTarget(out var o) && ReferenceEquals(o, target);
        var emptyGi = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi("high");
        var ext2 = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi("high"); ext2.RegisterBrick(new Ashfox.Sdk.VoxelGi.VoxelGiBrick(2, 0, 0, 1f));
        var w1 = runtime.LoadWorldFromJson(noGiDoc.ToJsonString(), "", "high");
        var w2 = runtime.LoadWorldFromJson(noGiDoc.ToJsonString(), "", "high");
        w1.RegisterVoxelGi(ext);
        Check((bool)giActiveF.GetValue(w1) && OwnsGi(w1) && ((Vector4[])giKeysF.GetValue(w1)).Count(v => v.w >= 0f) == 8, "GI empty replay attach");
        w1.RegisterVoxelGi(emptyGi);
        Check(ReferenceEquals(w1.VoxelGi, emptyGi) && !(bool)giActiveF.GetValue(w1) && giOwnerF.GetValue(null) == null && ((Vector4[])giKeysF.GetValue(w1)).All(v => v.w == -1f) && ext.ActiveBrickCount == 8, "GI empty replay replace");
        w1.RegisterVoxelGi(ext); w2.RegisterVoxelGi(ext2);
        var k2 = ((Vector4[])giKeysF.GetValue(w2))[0];
        Check((bool)giActiveF.GetValue(w2) && OwnsGi(w2) && k2.x == 2f && k2.y == 0f && k2.z == 0f && k2.w == ext2.GetBrickSlot(2, 0, 0), "GI second world owns globals");
        w1.Dispose();
        Check(w1.VoxelGi == null && !(bool)giActiveF.GetValue(w1) && OwnsGi(w2) && (bool)giActiveF.GetValue(w2) && w2.ActiveGiBrickCount == 1 && ext.ActiveBrickCount == 8 && ext2.ActiveBrickCount == 1, "GI dispose keeps other owner and borrowed");
        w2.Dispose(); emptyGi.Dispose(); ext2.Dispose();
        ext.Dispose(); runtime.DisposeWorlds();
        // #3125: three-axis border exchange (halos get opposite core, cores blend) and eviction (Y=-1..0 included).
        var giT = typeof(Ashfox.Sdk.VoxelGi.AshfoxVoxelGi);
        float[] expA = { 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12 }, expB = { 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16 };
        float[] expM = { 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14 }, expK = { 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32 }, expZ = new float[12];
        int farI = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.CellIndex(4, 4, 4);
        int CellAt(int ax, int c) => ax == 0 ? Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.CellIndex(c, 2, 3) : (ax == 1 ? Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.CellIndex(2, c, 3) : Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.CellIndex(2, 3, c));
        float[] ReadSh(Ashfox.Sdk.VoxelGi.VoxelGiBrick bk, int idx) => new[] { bk.ShR, bk.ShG, bk.ShB }.SelectMany(a => a.Skip(idx * 4).Take(4)).ToArray();
        void WriteSh(Ashfox.Sdk.VoxelGi.VoxelGiBrick bk, int idx, float[] v) { var chs = new[] { bk.ShR, bk.ShG, bk.ShB }; for (int k = 0; k < 12; k++) chs[k / 4][idx * 4 + k % 4] = v[k]; }
        int PackIdx(int sl, int ax, int c) { int px = ax == 0 ? c : 2, py = ax == 1 ? c : (ax == 0 ? 2 : 3), pz = ax == 2 ? c : 3; return ((sl / 8) * 10 + pz) * 800 + (sl % 8) * 100 + py * 10 + px; }
        foreach (var (lo, hi, ax) in new[] { (new Vector3Int(0, 0, 0), new Vector3Int(1, 0, 0), 0), (new Vector3Int(0, -1, 0), new Vector3Int(0, 0, 0), 1), (new Vector3Int(0, 0, 0), new Vector3Int(0, 0, 1), 2) })
        foreach (int end in new[] { 0, 1 })
        foreach (bool baked in ax == 1 ? new[] { false, true } : new[] { false })
        {
            var gi = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi("high");
            var ba = new Ashfox.Sdk.VoxelGi.VoxelGiBrick(lo.x, lo.y, lo.z, 1f) { BakedSh = baked };
            var bb = new Ashfox.Sdk.VoxelGi.VoxelGiBrick(hi.x, hi.y, hi.z, 1f) { BakedSh = baked };
            gi.RegisterBrick(ba); gi.RegisterBrick(bb); gi.StepDirty(Vector3.up, Color.black, 0f);
            var dirty = (List<Vector3Int>)giT.GetField("_dirtyQueue", Priv).GetValue(gi);
            Check(dirty.Count == 0, "GI border queue drained");
            WriteSh(ba, CellAt(ax, 8), expA); WriteSh(bb, CellAt(ax, 1), expB); WriteSh(ba, farI, expK); WriteSh(bb, farI, expK);
            giT.GetMethod("ExchangeBorders", Priv).Invoke(gi, null);
            Check(ReadSh(ba, CellAt(ax, 9)).SequenceEqual(expB) && ReadSh(bb, CellAt(ax, 0)).SequenceEqual(expA) && ReadSh(ba, CellAt(ax, 8)).SequenceEqual(expM) && ReadSh(bb, CellAt(ax, 1)).SequenceEqual(expM), $"GI border exchange ax={ax}");
            var drop = end == 1 ? hi : lo; var sk = end == 1 ? lo : hi; var sv = end == 1 ? ba : bb; int hc = end == 1 ? 9 : 0, sc = end == 1 ? 8 : 1;
            int slot = gi.GetBrickSlot(sk.x, sk.y, sk.z);
            giT.GetMethod("WritePackedSlot", Priv).Invoke(gi, new object[] { slot, sv });
            int applies = Texture2D.ApplyCount;
            Check(gi.EvictBrick(drop.x, drop.y, drop.z) && Texture2D.ApplyCount == applies + 1, "GI border evict & flush");
            Check(ReadSh(sv, CellAt(ax, hc)).SequenceEqual(expZ) && ReadSh(sv, CellAt(ax, sc)).SequenceEqual(expM) && ReadSh(sv, farI).SequenceEqual(expK), $"GI evict halo/core/far ax={ax} end={end}");
            var px = (Color[])giT.GetField("_packedPixels", Priv).GetValue(gi);
            var hpx = px[PackIdx(slot, ax, hc)]; var spx = px[PackIdx(slot, ax, sc)];
            Check(hpx.r == 0f && hpx.g == 0f && hpx.b == 0f && Near(spx.r, expM[0] * Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.LpvCosC0, 1e-4), $"GI evict packed refresh ax={ax} end={end}");
            Check(baked ? dirty.Count == 0 : (dirty.Count == 1 && dirty[0] == sk), $"GI evict requeue ax={ax} baked={baked}");
            gi.Dispose();
        }
        // #3156: refill freed voxel GI slots from still-resident chunks in deterministic order.
        byte[] MkGi(int cx, int[] ys, float rVal)
        {
            var buf = new byte[28 + ys.Length * 72048];
            buf[0] = 65; buf[1] = 71; buf[2] = 73; buf[3] = 66; buf[4] = 1; buf[6] = 8; buf[8] = 1; buf[10] = 10; buf[12] = 1;
            BitConverter.GetBytes(cx).CopyTo(buf, 16); BitConverter.GetBytes((uint)ys.Length).CopyTo(buf, 24);
            int ci = Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.CellIndex(1, 1, 1);
            for (int i = 0; i < ys.Length; i++)
            {
                int o = 28 + i * 72048;
                BitConverter.GetBytes(cx).CopyTo(buf, o); BitConverter.GetBytes(ys[i]).CopyTo(buf, o + 4);
                BitConverter.GetBytes(1f).CopyTo(buf, o + 12); BitConverter.GetBytes(8f).CopyTo(buf, o + 28);
                BitConverter.GetBytes(8f).CopyTo(buf, o + 32); BitConverter.GetBytes(8f).CopyTo(buf, o + 36);
                buf[o + 40] = 1; buf[o + 41] = 1; BitConverter.GetBytes((uint)1000).CopyTo(buf, o + 44);
                BitConverter.GetBytes(1f).CopyTo(buf, o + 8048 + ci * 4); BitConverter.GetBytes(rVal).CopyTo(buf, o + 24048 + ci * 16);
            }
            return buf;
        }
        var rf = runtime.LoadWorldFromJson(noGiDoc.ToJsonString(), "", "high");
        for (int cx = 0; cx < 64; cx++) rf.RegisterChunk(cx, 0, null, giBin: MkGi(cx, new[] { 0 }, 0.25f));
        rf.RegisterChunk(65, 0, null, giBin: MkGi(65, new[] { 0 }, 0.6f));
        rf.RegisterChunk(64, 0, null, giBin: MkGi(64, new[] { 0 }, 0.75f));
        Check(rf.ActiveGiBrickCount == 64 && !rf.VoxelGi.HasBrick(64, 0, 0) && !rf.VoxelGi.HasBrick(65, 0, 0), "GI refill baseline 64+blocked");
        Check(rf.ApplyChunkGi(64, 0, MkGi(64, new[] { 0 }, 0.9f)), "GI refill replace blocked");
        int rfApplies = Texture2D.ApplyCount;
        Check(rf.UnloadChunk(0, 0) && rf.ActiveGiBrickCount == 64 && Texture2D.ApplyCount > rfApplies, "GI refill recovers and flushes");
        int r64 = rf.VoxelGi.GetBrickSlot(64, 0, 0);
        var rpx = ((Color[])giT.GetField("_packedPixels", Priv).GetValue(rf.VoxelGi))[((r64 / 8) * 10 + 1) * 800 + (r64 % 8) * 100 + 11];
        Check(r64 >= 0 && !rf.VoxelGi.HasBrick(0, 0, 0) && !rf.VoxelGi.HasBrick(65, 0, 0) && ((Vector4[])giKeysF.GetValue(rf)).Any(v => v.x == 64f && v.y == 0f && v.z == 0f && v.w == r64) && Near(rpx.r, 0.9f * Ashfox.Sdk.VoxelGi.AshfoxVoxelGi.LpvCosC0, 1e-4), "GI refill key/packed/order");
        Check(rf.UnloadChunk(65, 0) && rf.UnloadChunk(1, 0) && rf.ActiveGiBrickCount == 63 && !rf.VoxelGi.HasBrick(65, 0, 0), "GI blocked-first unload no resurrection");
        rf.RegisterChunk(70, 0, null, giBin: MkGi(70, new[] { 2, 0 }, 0.8f));
        int p70_0 = rf.VoxelGi.GetBrickSlot(70, 0, 0);
        Check(rf.ActiveGiBrickCount == 64 && p70_0 >= 0 && !rf.VoxelGi.HasBrick(70, 2, 0), "GI partial overflow keeps lowest coord");
        Check(rf.UnloadChunk(2, 0) && rf.ActiveGiBrickCount == 64 && rf.VoxelGi.GetBrickSlot(70, 0, 0) == p70_0 && rf.VoxelGi.HasBrick(70, 2, 0), "GI partial refill preserves valid slot");
        rf.RegisterChunk(71, 0, null, giBin: MkGi(71, new[] { 0 }, 0.5f));
        var rExt = new Ashfox.Sdk.VoxelGi.AshfoxVoxelGi("high"); rf.RegisterVoxelGi(rExt); rf.Dispose();
        Check(rf.VoxelGi == null && ((System.Collections.IDictionary)wt.GetField("_giBlockedChunks", Priv).GetValue(rf)).Count == 0 && rExt.ActiveBrickCount == 64, "GI refill dispose keeps borrowed and clears blocked");
        rExt.Dispose();
        return "8:0:8";
    }

    static string RunWorldDataContract(JsonElement wetRoot)
    {
        var baseNode = JsonNode.Parse(wetRoot.GetProperty("worldData").GetRawText()).AsObject();
        foreach (var c in baseNode["chunks"].AsArray())
            if (c is JsonObject co) { co.Remove("giBinPath"); co.Remove("giBrickCount"); co.Remove("voxelGi"); }
        string compactJson = baseNode.ToJsonString();
        var reordered = new JsonObject { ["canopyFile"] = baseNode["canopyFile"].DeepClone(), ["seaLevel"] = baseNode["seaLevel"].DeepClone() };
        foreach (var kv in baseNode) if (!reordered.ContainsKey(kv.Key)) reordered[kv.Key] = kv.Value?.DeepClone();
        var runtime = new AshfoxRuntime();
        foreach (var json in new[] { compactJson, reordered.ToJsonString() })
        {
            var w = runtime.LoadWorldFromJson(json, ".");
            Check(Near(w.Manifest.seaLevel, 2f, 1e-5) && w.Manifest.worldState.urbanStageLighting, "seaLevel and urbanStageLighting hydrated");
            Check(w.Manifest.worldState.nightLights.Length == 1 && w.Manifest.worldState.nightLights[0].id == "lamp\"a", "escaped night light id preserved");
            Check(w.Manifest.worldState.interiorLights.Length == 1 && w.Manifest.worldState.interiorLights[0].enclosure != null, "interior light enclosure hydrated");
            Check(w.Manifest.worldState.subterraneanLights.Length == 1, "subterranean light hydrated");
            Check(w.Manifest.zones.Length == 1 && w.Manifest.zones[0].name == "zone\"a" && Near(w.Manifest.zones[0].spawnPoints[0].x, -2f, 1e-4), "escaped zone name and spawn point hydrated");
            Check(w.HasCanopy && w.CanopyGlb != null && w.CanopyFile == "raw/world_canopy.glb", "canopy acquired once");
            var c1 = new GameObject("c1"); var c2 = new GameObject("c2");
            Check(w.RegisterCanopy(c1) && !w.RegisterCanopy(c2) && ReferenceEquals(w.CanopyObject, c1), "RegisterCanopy prevents duplicate");
            w.RegisterChunk(0, 0, null); w.UnloadChunk(0, 0); w.RegisterChunk(0, 0, null);
            Check(w.HasCanopy && ReferenceEquals(w.CanopyObject, c1), "canopy survives chunk churn");
            var life = w.Life;
            Check(life != null && life.residents[0].loops[0].points.Count == 2 && life.residents[0].loops[0].stops[0].hasSeat && Near(life.residents[0].loops[0].stops[0].seat.x, -1f, 1e-4), "life resident route and seat");
            Check(life.animals[0].yard == "pasture_north" && Near(life.animals[0].speedMps, 2.1f, 1e-4) && life.animals[0].loops.Count == 1, "life animal pasture and speed");
            Check(life.flocks[0].hasCenter && Near(life.flocks[0].center.x, -4f, 1e-4) && Near(life.flocks[0].radius, 14f, 1e-4), "life flock center and radius");
            Check(life.vehicles[0].hasPhase && Near(life.vehicles[0].phase, 0.25f, 1e-4) && life.vehicles[0].holds.Count == 1 && life.vehicles[0].points.Count == 2, "life vehicle route and holds");
            w.Dispose();
            Check(!w.HasCanopy && w.CanopyGlb == null && w.CanopyObject == null, "dispose releases canopy");
        }
        // Rollback on missing / traversal canopyFile.
        foreach (var badCanopy in new[] { "../escape.glb", "raw/missing_canopy.glb" })
        {
            var bc = JsonNode.Parse(compactJson).AsObject(); bc["canopyFile"] = badCanopy;
            ExpectThrows<InvalidDataException>(() => runtime.LoadWorldFromJson(bc.ToJsonString(), "."), "reject canopy " + badCanopy);
        }
        // Malformed stage, lights, and life spatial/stage fields rejected.
        var badCases = new (string label, Action<JsonObject> mutate)[]
        {
            ("urbanStageLighting", o => o["worldState"]["urbanStageLighting"] = "yes"),
            ("stage hex", o => o["worldState"]["timeStages"][0]["skyColor"] = "bad"),
            ("unknown fixture", o => o["worldState"]["nightLights"][0]["fixture"] = "nope"),
            ("building light no id", o => o["worldState"]["nightLights"][0].AsObject().Remove("id")),
            ("bad enclosure", o => o["worldState"]["interiorLights"][0]["enclosure"]["min"] = new JsonArray(1, 2)),
            ("bad life stage", o => o["worldState"]["life"]["flocks"][0]["stages"] = new JsonArray("midnight")),
            ("bad flock radius", o => o["worldState"]["life"]["flocks"][0]["radius"] = -1),
            ("bad stop.at", o => o["worldState"]["life"]["residents"][0]["loops"][0]["stops"][0]["at"] = 99),
            ("bad flock center", o => o["worldState"]["life"]["flocks"][0]["center"] = new JsonArray(1, 2)),
        };
        foreach (var (label, mutate) in badCases)
        {
            var bad = JsonNode.Parse(compactJson).AsObject(); mutate(bad);
            ExpectThrows<FormatException>(() => runtime.LoadWorldFromJson(bad.ToJsonString(), "."), "reject " + label);
        }
        // Water occupancy vs fallback height: dry cave below sea level, wet cell, shoreline, absent water.
        var ww = runtime.LoadWorldFromJson(compactJson, ".");
        const System.Reflection.BindingFlags Priv = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
        var wt = typeof(AshfoxWorldHandle);
        var cam = new Camera(); cam.transform.position = new Vector3(1f, -5f, 1f);
        Check(float.IsNaN(ww.SampleWaterCellY(cam.transform.position)) && Near(ww.UpdateUnderwaterOptics(cam), 0f, 1e-5), "absent water dry below sea level");
        wt.GetMethod("EnsureWaterGrid", Priv).Invoke(ww, null);
        wt.GetMethod("MarkWaterCell", Priv).Invoke(ww, new object[] { 8, 8, 2f });
        cam.transform.position = new Vector3(1f, 1f, 1f);
        Check(Near(ww.SampleWaterCellY(cam.transform.position), 2f, 1e-5) && Near(ww.UpdateUnderwaterOptics(cam), 1f, 1e-5), "wet cell submerged");
        cam.transform.position = new Vector3(1f, 3f, 1f);
        Check(Near(ww.UpdateUnderwaterOptics(cam), 0f, 1e-5), "above wet cell dry");
        cam.transform.position = new Vector3(4.1f, -5f, 1f);
        Check(float.IsNaN(ww.SampleWaterCellY(cam.transform.position)) && Near(ww.UpdateUnderwaterOptics(cam), 0f, 1e-5), "dry cave/shoreline below sea level stays dry next to wet cell");
        Check(Near(ww.ResolveWaterYAt(cam.transform.position), 2f, 1e-5), "fallback height separate from occupancy");
        cam.transform.position = new Vector3(999f, -5f, 1f);
        Check(float.IsNaN(ww.SampleWaterCellY(cam.transform.position)) && Near(ww.UpdateUnderwaterOptics(cam), 0f, 1e-5), "out-of-bounds stays dry");
        ww.Dispose();
        runtime.DisposeWorlds();
        var sd = JsonNode.Parse(compactJson).AsObject(); sd["chunks"][0]["subBinPath"] = "m.sub.bin";
        var sw = runtime.LoadWorldFromJson(sd.ToJsonString(), ".");
        ExpectThrows<InvalidDataException>(() => sw.RegisterChunk(0, 0, null, subBin: new byte[12] { 66, 83, 85, 66, 1, 0, 2, 0, 0, 0, 0, 0 }), "corrupt sub");
        sw.Dispose(); runtime.DisposeWorlds();
        return "2603:ok";
    }

    static string RunPass()
    {
        using var wetDoc = JsonDocument.Parse(File.ReadAllText("wet.json"));
        var wetRoot = wetDoc.RootElement;
        return string.Join("|",
            RunPoints(),
            RunWetAndMeshopt(wetRoot),
            RunAmbience(wetRoot),
            RunCamera(wetRoot),
            RunAmbientAndPopulation(wetRoot),
            RunCrowdBat(wetRoot),
            RunZoneSpawnPoints(wetRoot),
            RunWaterUnload(wetRoot),
            RunVoxelGi(wetRoot),
            RunWorldDataContract(wetRoot));
    }

    static void Main()
    {
        using var wetDoc = JsonDocument.Parse(File.ReadAllText("wet.json"));
        var (chunkSha, cameraSha) = VerifyRawGlbs(wetDoc.RootElement);
        string first = RunPass();
        string second = RunPass();
        Check(first == second, $"Non-deterministic native C# conformance output:\n{first}\nvs\n{second}");
        Console.WriteLine("ASHFOX_RAW_GLB_SHA256:" + chunkSha + ":" + cameraSha);
        Console.WriteLine("ASHFOX_NATIVE_CONFORMANCE_OK");
    }
}

namespace UnityEngine.Rendering
{
    public sealed class VolumeProfile : UnityEngine.Object
    {
        public readonly List<UnityEngine.Object> components = new();
        public bool allowAdd = true;
        public bool TryGet<T>(out T c) where T : class { c = components.OfType<T>().FirstOrDefault(); return c != null; }
        public T Add<T>(bool overrides = false) where T : class, new() { if (!allowAdd) return null; var c = new T(); if (c is UnityEngine.Object o) components.Add(o); return c; }
        public void Remove(Type type) { int i = components.FindIndex(c => c != null && c.GetType() == type); if (i >= 0) components.RemoveAt(i); }
    }
    public sealed class Volume : Component
    {
        public VolumeProfile sharedProfile;
        public VolumeProfile RawProfile;
        public bool HasInstantiatedProfile() => RawProfile != null;
        public VolumeProfile profile { get => RawProfile ??= CloneShared(); set => RawProfile = value; }
        private VolumeProfile CloneShared()
        {
            var p = new VolumeProfile { name = sharedProfile?.name, allowAdd = sharedProfile?.allowAdd ?? true };
            if (sharedProfile != null) foreach (var c in sharedProfile.components) p.components.Add(c is Universal.ColorAdjustments ca ? new Universal.ColorAdjustments { postExposure = { overrideState = ca.postExposure.overrideState, value = ca.postExposure.value } } : c);
            return p;
        }
    }
}
namespace UnityEngine.Rendering.Universal
{
    public sealed class FloatParameter { public bool overrideState { get; set; } public float value { get; set; } }
    public sealed class ColorAdjustments : UnityEngine.Object { public FloatParameter postExposure = new(); }
}
