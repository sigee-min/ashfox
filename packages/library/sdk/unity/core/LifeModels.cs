[Serializable] public sealed class AshfoxWorldLife
    {
        [Serializable] public sealed class Animal { public string species; }
        [Serializable] public sealed class Vehicle { public string kind; }
        [Serializable] public sealed class Flock { public int count; }
        public WorldAmbientEmitter[] ambientEmitters;
        public WorldAmbientPresets ambientPresets;
        public string[] archetypes;
        public Animal[] animals;
        public Vehicle[] vehicles;
        public Flock[] flocks;
    }

    public sealed class AshfoxLifeModel
    {
        private static readonly Dictionary<string, string[]> Files = new Dictionary<string, string[]>
        {
// @ashfox:life-paths
        };
        private static readonly Dictionary<string, string> Vehicles = new Dictionary<string, string>
        {
// @ashfox:vehicle-models
        };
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

        internal static Dictionary<string, AshfoxLifeModel> Load(AshfoxWorldLife life, string baseDir)
        {
            var models = new Dictionary<string, AshfoxLifeModel>();
            if (life == null) return models;
            var ids = new HashSet<string>(life.archetypes ?? Array.Empty<string>());
            if (life.animals != null) foreach (var animal in life.animals) ids.Add(animal.species);
            if (life.vehicles != null) foreach (var vehicle in life.vehicles) ids.Add(Vehicles[vehicle.kind]);
            if (life.flocks != null && life.flocks.Length > 0) ids.Add("@ashfox:life-flock");
            foreach (var id in ids) models.Add(id, new AshfoxLifeModel(baseDir, Files[id]));
            return models;
        }
    }
