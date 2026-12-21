[Serializable] public sealed class AshfoxWorldLife
    {
        [Serializable] public sealed class Stop
        {
            public int at { get; internal set; }
            public string activity { get; internal set; } = "";
            public float facingDeg { get; internal set; }
            public float dwellS { get; internal set; }
            public bool hasSeat { get; internal set; }
            public Vector3 seat { get; internal set; }
        }
        [Serializable] public sealed class Loop
        {
            [NonSerialized] public readonly List<string> stages = new List<string>();
            [NonSerialized] public readonly List<Vector3> points = new List<Vector3>();
            [NonSerialized] public readonly List<Stop> stops = new List<Stop>();
        }
        [Serializable] public sealed class Hold
        {
            public int at { get; internal set; }
            public float dwellS { get; internal set; }
        }
        [Serializable] public sealed class Animal
        {
            public string species, feed;
            public float scale;
            public string id { get; internal set; } = "";
            public string settlement { get; internal set; } = "";
            public string yard { get; internal set; } = "";
            public float speedMps { get; internal set; }
            [NonSerialized] public readonly List<Loop> loops = new List<Loop>();
        }
        [Serializable] public sealed class Vehicle
        {
            public string kind, model;
            public string id { get; internal set; } = "";
            public string settlement { get; internal set; } = "";
            public int color { get; internal set; }
            public float speedMps { get; internal set; }
            public float phase { get; internal set; }
            public bool hasPhase { get; internal set; }
            public bool closed { get; internal set; }
            [NonSerialized] public readonly List<Vector3> points = new List<Vector3>();
            [NonSerialized] public readonly List<Hold> holds = new List<Hold>();
            [NonSerialized] public readonly List<string> stages = new List<string>();
        }
        [Serializable] public sealed class Flock
        {
            public string model;
            public int count;
            public string id { get; internal set; } = "";
            public string settlement { get; internal set; } = "";
            public Vector3 center { get; internal set; }
            public bool hasCenter { get; internal set; }
            public float radius { get; internal set; }
            [NonSerialized] public readonly List<string> stages = new List<string>();
        }
        public WorldAmbientEmitter[] ambientEmitters;
        public WorldAmbientPresets ambientPresets;
        [Serializable] public sealed class Resident
        {
            public string model, carry;
            public float speedMps;
            public string id { get; internal set; } = "";
            public string settlement { get; internal set; } = "";
            public string home { get; internal set; } = "";
            public string trade { get; internal set; } = "";
            [NonSerialized] public readonly List<Loop> loops = new List<Loop>();
        }
        public Resident[] residents;
        public string[] residentModels;
        public Animal[] animals;
        public Vehicle[] vehicles;
        public Flock[] flocks;

        private static Vector3 ReadVec3(object raw, string label)
        {
            if (!AshfoxWorldWire.Vec3Ok(raw)) throw new FormatException(label + " must be a finite vec3");
            var p = (List<object>)raw;
            float x = (float)(double)p[0], y = (float)(double)p[1], z = (float)(double)p[2];
            if (!float.IsFinite(x) || !float.IsFinite(y) || !float.IsFinite(z)) throw new FormatException(label + " must be finite");
            return AshfoxGltfSpace.ToUnity(new Vector3(x, y, z));
        }

        private static void ReadPoints(Dictionary<string, object> src, List<Vector3> dst, string label)
        {
            dst.Clear();
            if (!src.TryGetValue("points", out var raw)) return;
            if (!(raw is List<object> list)) throw new FormatException(label + ".points must be a list");
            for (int i = 0; i < list.Count; i++) dst.Add(ReadVec3(list[i], label + ".points[" + i + "]"));
        }

        private static void ReadStages(Dictionary<string, object> src, List<string> dst, string label)
        {
            dst.Clear();
            if (!src.TryGetValue("stages", out var raw)) return;
            if (!(raw is List<object> list)) throw new FormatException(label + ".stages must be a list");
            for (int i = 0; i < list.Count; i++)
            {
                if (!AshfoxWorldWire.IsTimeStage(list[i])) throw new FormatException(label + ".stages[" + i + "] is not a time stage");
                dst.Add((string)list[i]);
            }
        }

        private static void ReadLoops(Dictionary<string, object> src, List<Loop> dst, string label)
        {
            dst.Clear();
            if (!src.TryGetValue("loops", out var raw)) return;
            if (!(raw is List<object> list)) throw new FormatException(label + ".loops must be a list");
            for (int i = 0; i < list.Count; i++)
            {
                string ll = label + ".loops[" + i + "]";
                if (!(list[i] is Dictionary<string, object> d)) throw new FormatException(ll + " must be an object");
                var loop = new Loop();
                ReadStages(d, loop.stages, ll);
                ReadPoints(d, loop.points, ll);
                if (d.TryGetValue("stops", out var sr))
                {
                    if (!(sr is List<object> stops)) throw new FormatException(ll + ".stops must be a list");
                    for (int j = 0; j < stops.Count; j++)
                    {
                        string sl = ll + ".stops[" + j + "]";
                        if (!(stops[j] is Dictionary<string, object> sd)) throw new FormatException(sl + " must be an object");
                        if (!sd.TryGetValue("at", out var atv) || !AshfoxWorldWire.Whole(atv, 0) || (loop.points.Count > 0 && (double)atv >= loop.points.Count))
                            throw new FormatException(sl + ".at is out of range");
                        if (!sd.TryGetValue("dwellS", out var dv) || !AshfoxWorldWire.IsNum(dv, out double dwell) || dwell < 0)
                            throw new FormatException(sl + ".dwellS must be non-negative");
                        if (!sd.TryGetValue("facingDeg", out var fv) || !AshfoxWorldWire.IsNum(fv, out double facing))
                            throw new FormatException(sl + ".facingDeg must be finite");
                        if (!sd.TryGetValue("activity", out var acv) || !(acv is string act) || act.Length == 0)
                            throw new FormatException(sl + ".activity must be a non-empty string");
                        var stop = new Stop { at = (int)(double)atv, activity = act, facingDeg = (float)facing, dwellS = (float)dwell };
                        if (sd.TryGetValue("seat", out var sv)) { stop.hasSeat = true; stop.seat = ReadVec3(sv, sl + ".seat"); }
                        loop.stops.Add(stop);
                    }
                }
                dst.Add(loop);
            }
        }

        private static string OptStr(Dictionary<string, object> d, string key) =>
            d.TryGetValue(key, out var v) && v is string s ? s : "";

        private static float OptPos(Dictionary<string, object> d, string key, string label)
        {
            if (!d.TryGetValue(key, out var v)) return 0f;
            if (!AshfoxWorldWire.IsNum(v, out double n) || n <= 0 || !float.IsFinite((float)n))
                throw new FormatException(label + "." + key + " must be positive finite");
            return (float)n;
        }

        internal void Bind(Dictionary<string, object> raw)
        {
            if (raw == null) return;
            if (raw.TryGetValue("residents", out var rRaw) && rRaw is List<object> rList)
            {
                residents = new Resident[rList.Count];
                for (int i = 0; i < rList.Count; i++)
                {
                    string lbl = "worldState.life.residents[" + i + "]";
                    if (!(rList[i] is Dictionary<string, object> d)) throw new FormatException(lbl + " must be an object");
                    var r = new Resident {
                        id = OptStr(d, "id"), settlement = OptStr(d, "settlement"), home = OptStr(d, "home"),
                        trade = OptStr(d, "trade"), model = OptStr(d, "model"), carry = OptStr(d, "carry"),
                        speedMps = OptPos(d, "speedMps", lbl),
                    };
                    ReadLoops(d, r.loops, lbl);
                    residents[i] = r;
                }
            }
            if (raw.TryGetValue("animals", out var aRaw) && aRaw is List<object> aList)
            {
                animals = new Animal[aList.Count];
                for (int i = 0; i < aList.Count; i++)
                {
                    string lbl = "worldState.life.animals[" + i + "]";
                    if (!(aList[i] is Dictionary<string, object> d)) throw new FormatException(lbl + " must be an object");
                    var a = new Animal {
                        id = OptStr(d, "id"), settlement = OptStr(d, "settlement"), yard = OptStr(d, "yard"),
                        species = OptStr(d, "species"), feed = OptStr(d, "feed"),
                        scale = OptPos(d, "scale", lbl), speedMps = OptPos(d, "speedMps", lbl),
                    };
                    ReadLoops(d, a.loops, lbl);
                    animals[i] = a;
                }
            }
            if (raw.TryGetValue("flocks", out var fRaw) && fRaw is List<object> fList)
            {
                flocks = new Flock[fList.Count];
                for (int i = 0; i < fList.Count; i++)
                {
                    string lbl = "worldState.life.flocks[" + i + "]";
                    if (!(fList[i] is Dictionary<string, object> d)) throw new FormatException(lbl + " must be an object");
                    var f = new Flock {
                        id = OptStr(d, "id"), settlement = OptStr(d, "settlement"), model = OptStr(d, "model"),
                        radius = OptPos(d, "radius", lbl),
                    };
                    if (d.TryGetValue("count", out var cv))
                    {
                        if (!AshfoxWorldWire.Whole(cv, 1) || (double)cv > int.MaxValue) throw new FormatException(lbl + ".count must be a positive integer");
                        f.count = (int)(double)cv;
                    }
                    if (d.TryGetValue("center", out var ctv)) { f.hasCenter = true; f.center = ReadVec3(ctv, lbl + ".center"); }
                    ReadStages(d, f.stages, lbl);
                    flocks[i] = f;
                }
            }
            if (raw.TryGetValue("vehicles", out var vRaw) && vRaw is List<object> vList)
            {
                vehicles = new Vehicle[vList.Count];
                for (int i = 0; i < vList.Count; i++)
                {
                    string lbl = "worldState.life.vehicles[" + i + "]";
                    if (!(vList[i] is Dictionary<string, object> d)) throw new FormatException(lbl + " must be an object");
                    var v = new Vehicle {
                        id = OptStr(d, "id"), settlement = OptStr(d, "settlement"), kind = OptStr(d, "kind"),
                        model = OptStr(d, "model"), speedMps = OptPos(d, "speedMps", lbl),
                    };
                    if (d.TryGetValue("color", out var colv))
                    {
                        if (!AshfoxWorldWire.Whole(colv, 0) || (double)colv > int.MaxValue) throw new FormatException(lbl + ".color must be a non-negative integer");
                        v.color = (int)(double)colv;
                    }
                    if (d.TryGetValue("phase", out var phv))
                    {
                        if (!AshfoxWorldWire.IsNum(phv, out double ph) || !float.IsFinite((float)ph)) throw new FormatException(lbl + ".phase must be finite");
                        v.hasPhase = true; v.phase = (float)ph;
                    }
                    if (d.TryGetValue("closed", out var clv))
                    {
                        if (!(clv is bool cl)) throw new FormatException(lbl + ".closed must be a boolean");
                        v.closed = cl;
                    }
                    ReadPoints(d, v.points, lbl);
                    ReadStages(d, v.stages, lbl);
                    if (d.TryGetValue("holds", out var hv))
                    {
                        if (!(hv is List<object> holds)) throw new FormatException(lbl + ".holds must be a list");
                        for (int j = 0; j < holds.Count; j++)
                        {
                            string hl = lbl + ".holds[" + j + "]";
                            if (!(holds[j] is Dictionary<string, object> hd)) throw new FormatException(hl + " must be an object");
                            if (!hd.TryGetValue("at", out var atv) || !AshfoxWorldWire.Whole(atv, 0) || (v.points.Count > 0 && (double)atv >= v.points.Count))
                                throw new FormatException(hl + ".at is out of range");
                            if (!hd.TryGetValue("dwellS", out var dv) || !AshfoxWorldWire.IsNum(dv, out double dwell) || dwell < 0)
                                throw new FormatException(hl + ".dwellS must be non-negative");
                            v.holds.Add(new Hold { at = (int)(double)atv, dwellS = (float)dwell });
                        }
                    }
                    vehicles[i] = v;
                }
            }
        }
    }

    public sealed class AshfoxLifeModel
    {
        public byte[] Glb { get; }
        public byte[] Bat { get; }
        public AshfoxCrowdMeta Meta { get; }
        public IReadOnlyDictionary<string, AshfoxCrowdClip> Clips { get; }

        private AshfoxLifeModel(string baseDir, string[] paths)
        {
            Glb = File.ReadAllBytes(Path.Combine(baseDir, paths[0]));
            if (Glb.Length < 12 || Encoding.ASCII.GetString(Glb, 0, 4) != "glTF")
                throw new InvalidDataException(paths[0]);
            if (paths.Length == 1) return;
            Bat = File.ReadAllBytes(Path.Combine(baseDir, paths[1]));
            string json = File.ReadAllText(Path.Combine(baseDir, paths[2]));
            Meta = JsonUtility.FromJson<AshfoxCrowdMeta>(json);
            Clips = AshfoxRuntime.ParseBatClipsJson(json);
            if (Meta == null || Clips.Count == 0 || Bat.Length == 0 || Bat.Length != (long)Meta.width * Meta.height * 8)
                throw new InvalidDataException(paths[1]);
        }

        private static bool Valid(string id) =>
            id != null && System.Text.RegularExpressions.Regex.IsMatch(id, @"^[A-Za-z_][A-Za-z0-9_]*\z");

        private static void Bind(Dictionary<string, string> roles, string id, string role)
        {
            if (!Valid(id) || (roles.TryGetValue(id, out var previous) && previous != role))
                throw new InvalidDataException("Invalid life model");
            roles[id] = role;
        }

        internal static Dictionary<string, AshfoxLifeModel> Load(AshfoxWorldLife life, string baseDir)
        {
            var models = new Dictionary<string, AshfoxLifeModel>();
            if (life == null) return models;
            if (life.residentModels == null) throw new InvalidDataException("Missing resident models");
            var roles = new Dictionary<string, string>();
            foreach (var id in life.residentModels)
            {
                if (!Valid(id)) throw new InvalidDataException("Invalid resident model");
                if (roles.ContainsKey(id)) throw new InvalidDataException("Duplicate resident model");
                roles.Add(id, "resident");
            }
            if (life.residents != null) foreach (var resident in life.residents)
                if (!Valid(resident.model) || !roles.ContainsKey(resident.model) || !(resident.speedMps > 0) ||
                    (resident.carry != "none" && resident.carry != "night" && resident.carry != "dusk"))
                    throw new InvalidDataException("Invalid resident");
            if (life.animals != null) foreach (var animal in life.animals)
            {
                if (!Valid(animal.feed) || !(animal.scale > 0))
                    throw new InvalidDataException("Invalid livestock");
                Bind(roles, animal.species, "animal:" + animal.feed + ":" + animal.scale);
            }
            if (life.vehicles != null) foreach (var vehicle in life.vehicles)
            {
                if (!Valid(vehicle.kind)) throw new InvalidDataException("Invalid vehicle");
                Bind(roles, vehicle.model, "vehicle");
            }
            if (life.flocks != null) foreach (var flock in life.flocks) Bind(roles, flock?.model, "flock");
            foreach (var pair in roles)
            {
                var prefix = "npcs/" + pair.Key;
                var files = pair.Value == "vehicle" ? new[] { prefix + ".glb" }
                    : new[] { prefix + ".glb", prefix + ".bat.bin", prefix + ".bat.json" };
                models.Add(pair.Key, new AshfoxLifeModel(baseDir, files));
            }
            return models;
        }
    }
