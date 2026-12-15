[Serializable] public sealed class AshfoxWorldLife
    {
        [Serializable] public sealed class Animal { public string species, feed; public float scale; }
        [Serializable] public sealed class Vehicle { public string kind, model; }
        [Serializable] public sealed class Flock { public int count; }
        public WorldAmbientEmitter[] ambientEmitters;
        public WorldAmbientPresets ambientPresets;
        [Serializable] public sealed class Resident { public string model, carry; public float speedMps; }
        public Resident[] residents;
        public string[] residentModels;
        public Animal[] animals;
        public Vehicle[] vehicles;
        public Flock[] flocks;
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
                if (!Valid(animal.feed) || !(animal.scale > 0) || animal.species == "@ashfox:life-flock")
                    throw new InvalidDataException("Invalid livestock");
                Bind(roles, animal.species, "animal:" + animal.feed + ":" + animal.scale);
            }
            if (life.vehicles != null) foreach (var vehicle in life.vehicles)
            {
                if (!Valid(vehicle.kind)) throw new InvalidDataException("Invalid vehicle");
                Bind(roles, vehicle.model, "vehicle");
            }
            if (life.flocks != null && life.flocks.Length > 0) Bind(roles, "@ashfox:life-flock", "flock");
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
