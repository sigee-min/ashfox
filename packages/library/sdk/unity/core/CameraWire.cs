    /// <summary>Immutable projection of a closed camera record from the compiler.</summary>
    public sealed class ResolvedCamera
    {
        public readonly string viewKind, preset, focus;
        public readonly float fov, aperture, distance, maxCocPx;
        public readonly Exposure exposure;
        public sealed class Exposure
        {
            public readonly string mode, metering;
            public readonly double exposureEv, evCompensation, targetEv, minEv, maxEv;
            public readonly double brightenEvPerSec, darkenEvPerSec;

            internal Exposure(Dictionary<string, object> e)
            {
                mode = (string)e["mode"];
                metering = (string)e["metering"];
                exposureEv = (double)e["exposureEv"];
                evCompensation = (double)e["evCompensation"];
                targetEv = (double)e["targetEv"];
                minEv = (double)e["minEv"];
                maxEv = (double)e["maxEv"];
                brightenEvPerSec = (double)e["brightenEvPerSec"];
                darkenEvPerSec = (double)e["darkenEvPerSec"];
            }
        }

        // @ashfox:camera-rules

        private ResolvedCamera(Dictionary<string, object> lens)
        {
            viewKind = (string)lens["viewKind"];
            preset = (string)lens["preset"];
            focus = (string)lens["focus"];
            fov = (float)(double)lens["fov"];
            aperture = (float)(double)lens["aperture"];
            distance = (float)(double)lens["distance"];
            maxCocPx = (float)(double)lens["maxCocPx"];
            exposure = new Exposure((Dictionary<string, object>)lens["exposure"]);
        }

        private static string ExposureError(Dictionary<string, object> e)
        {
            double target = (double)e["targetEv"];
            double lo = (double)e["minEv"], hi = (double)e["maxEv"];
            if (lo > hi || target != (double)e["exposureEv"] + (double)e["evCompensation"])
                return "camera.exposure invalid range or targetEv";
            if (target < -126 || target > 127) return "camera.exposure.targetEv out of bounds";
            if ((string)e["mode"] == "auto" && (target + lo < -126 || target + hi > 127))
                return "camera.exposure auto range out of bounds";
            return null;
        }

        private static string Error(object raw)
        {
            var err = AshfoxWorldWire.RecordError(raw, Lens, "camera", true);
            if (err != null) return err;
            var lens = (Dictionary<string, object>)raw;
            err = AshfoxWorldWire.RecordError(lens["exposure"], Meter, "camera.exposure", true);
            if (err != null) return err;
            double d = (double)lens["distance"], a = (double)lens["aperture"];
            double radius = (double)lens["maxCocPx"], angle = (double)lens["fov"];
            if (d < Limits.minDistance || d > Limits.maxFinite) return "camera.distance out of bounds";
            if (a < Limits.minAperture || a > Limits.maxFinite) return "camera.aperture out of bounds";
            if (angle < Limits.minFov || angle > Limits.maxFov) return "camera.fov out of bounds";
            if (radius > Limits.maxCocPx || (radius > 0 && radius < Limits.minCocPx))
                return "camera.maxCocPx out of bounds";
            return ExposureError((Dictionary<string, object>)lens["exposure"]);
        }

        internal static string ManifestError(Dictionary<string, object> doc)
        {
            if (doc.TryGetValue("cameraSpawn", out var raw))
            {
                var err = AshfoxWorldWire.RecordError(raw, Spawn, "cameraSpawn", true);
                if (err != null) return err;
                var spawn = (Dictionary<string, object>)raw;
                err = Error(spawn["camera"]);
                if (err != null) return err;
                var lens = (Dictionary<string, object>)spawn["camera"];
                if ((string)lens["viewKind"] != "world_spawn" || (double)spawn["fovDeg"] != (double)lens["fov"])
                    return "cameraSpawn must match world_spawn camera";
            }
            if (!doc.TryGetValue("previews", out var previews)) return null;
            var names = new HashSet<string>();
            foreach (var item in (List<object>)previews)
            {
                var err = AshfoxWorldWire.RecordError(item, Preview, "preview", true);
                if (err != null) return err;
                var preview = (Dictionary<string, object>)item;
                if (!names.Add((string)preview["name"])) return "Duplicate world preview name";
                err = Error(preview["camera"]);
                if (err != null) return err;
                if ((string)((Dictionary<string, object>)preview["camera"])["viewKind"] != "world_preview")
                    return "preview requires world_preview camera";
            }
            return null;
        }

        internal static ResolvedCamera FromSpawn(object raw) =>
            new ResolvedCamera((Dictionary<string, object>)((Dictionary<string, object>)raw)["camera"]);

        public static ResolvedCamera Parse(string json) =>
            Read(new AshfoxWorldWire.JsonCursor(json).ReadDocument());

        private static ResolvedCamera Read(object raw)
        {
            var err = Error(raw);
            if (err != null) throw new FormatException(err);
            return new ResolvedCamera((Dictionary<string, object>)raw);
        }

        public static ResolvedCamera FromGlb(byte[] glb)
        {
            if (glb == null || glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67u ||
                BitConverter.ToUInt32(glb, 4) != 2 || BitConverter.ToUInt32(glb, 8) != glb.Length ||
                BitConverter.ToUInt32(glb, 16) != 0x4E4F534Au || BitConverter.ToUInt32(glb, 12) > glb.Length - 20)
                throw new FormatException("Invalid camera GLB");
            var json = Encoding.UTF8.GetString(glb, 20, BitConverter.ToInt32(glb, 12));
            object value = new AshfoxWorldWire.JsonCursor(json).ReadDocument();
            foreach (var key in new[] { "extras", "ashfox", "camera" })
                if (!(value is Dictionary<string, object> record) || !record.TryGetValue(key, out value))
                    throw new FormatException("Missing extras.ashfox.camera");
            return Read(value);
        }
    }
