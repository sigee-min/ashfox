    /// <summary>Immutable projection of a closed camera record from the compiler.</summary>
    public sealed class ResolvedCamera
    {
        public readonly string viewKind, preset, focus;
        public readonly float fov, distance;
        public readonly Exposure exposure;
        public sealed class Exposure
        {
            public readonly double exposureEv, evCompensation, targetEv;

            internal Exposure(Dictionary<string, object> e)
            {
                exposureEv = (double)e["exposureEv"];
                evCompensation = (double)e["evCompensation"];
                targetEv = (double)e["targetEv"];
            }
        }

        private ResolvedCamera(Dictionary<string, object> lens)
        {
            viewKind = (string)lens["viewKind"];
            preset = (string)lens["preset"];
            focus = (string)lens["focus"];
            fov = (float)(double)lens["fov"];
            distance = (float)(double)lens["distance"];
            exposure = new Exposure((Dictionary<string, object>)lens["exposure"]);
        }

        private static string ExposureTargetError(Dictionary<string, object> lens)
        {
            var e = (Dictionary<string, object>)lens["exposure"];
            return (double)e["targetEv"] != (double)e["exposureEv"] + (double)e["evCompensation"]
                ? "camera.exposure invalid targetEv" : null;
        }

        private static string Error(object raw) =>
            AshfoxWorldWire.RecordError(raw, AshfoxWorldWire.Schemas["Camera"], "camera", true) ??
            ExposureTargetError((Dictionary<string, object>)raw);

        internal static string ManifestError(Dictionary<string, object> doc)
        {
            if (doc.TryGetValue("cameraSpawn", out var raw))
            {
                var spawn = (Dictionary<string, object>)raw;
                var lens = (Dictionary<string, object>)spawn["camera"];
                var err = ExposureTargetError(lens);
                if (err != null) return err;
                if ((string)lens["viewKind"] != "world_spawn" || (double)spawn["fovDeg"] != (double)lens["fov"])
                    return "cameraSpawn must match world_spawn camera";
            }
            if (!doc.TryGetValue("previews", out var previews)) return null;
            foreach (Dictionary<string, object> preview in (List<object>)previews)
            {
                var lens = (Dictionary<string, object>)preview["camera"];
                var err = ExposureTargetError(lens);
                if (err != null) return err;
                if ((string)lens["viewKind"] != "world_preview") return "preview requires world_preview camera";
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
