        // All scheduler coordinates are glTF metres, including face indices.
        internal sealed class PointSchedule
        {
            private const int Count = AshfoxSdkTuning.Faces;
            private const int All = (1 << Count) - 1;
            private sealed class Cube
            {
                public Vector3 position;
                public float radius;
                public int dirty = All, statics = All, missing = All, ready;
                public readonly int[] since = new int[Count];
            }
            internal struct Job
            {
                public int light, face, since;
                public bool activating, staticDirty;
            }
            private readonly Dictionary<int, Cube> cubes = new Dictionary<int, Cube>();
            private readonly List<Job> pending = new List<Job>();
            private readonly List<Job> ordered = new List<Job>();
            private readonly List<Job> jobs = new List<Job>();

            private static float Axis(Vector3 p, int axis) => axis == 0 ? p.x : axis == 1 ? p.y : p.z;
            internal static int Mask(Vector3 position, float radius, Vector3 min, Vector3 max)
            {
                min -= position;
                max -= position;
                var closest = Vector3.Max(Vector3.zero, Vector3.Max(min, -max));
                int mask = 0;
                for (int face = 0; face < Count; face++)
                {
                    int axis = face / 2;
                    float u = Axis(closest, (axis + 1) % 3), v = Axis(closest, (axis + 2) % 3);
                    bool positive = (face & 1) == 0;
                    float near = positive ? Axis(min, axis) : -Axis(max, axis);
                    float far = positive ? Axis(max, axis) : -Axis(min, axis);
                    float depth = Math.Max(AshfoxSdkTuning.ShadowNear, Math.Max(near, Math.Max(u, v)));
                    if (depth <= far && depth * depth + u * u + v * v <= radius * radius) mask |= 1 << face;
                }
                return mask;
            }

            public void Activate(int id, Vector3 position, float radius, int frame)
            {
                if (cubes.TryGetValue(id, out var prev) && prev.position.Equals(position) && prev.radius == radius) return;
                var cube = new Cube { position = position, radius = radius };
                for (int i = 0; i < Count; i++) cube.since[i] = frame;
                cubes[id] = cube;
            }
            public void Deactivate(int id) => cubes.Remove(id);
            public void Invalidate(Bounds bounds, int frame, bool isStatic)
            {
                foreach (var cube in cubes.Values)
                {
                    int hit = Mask(cube.position, cube.radius, bounds.min, bounds.max);
                    int added = hit & ~cube.dirty;
                    for (int i = 0; i < Count; i++)
                        if ((added & (1 << i)) != 0) cube.since[i] = frame;
                    cube.dirty |= hit;
                    if (isStatic) cube.statics |= hit;
                }
            }

            private static int Oldest(Job a, Job b)
            {
                int age = a.since.CompareTo(b.since);
                if (age != 0) return age;
                return a.light == b.light ? a.face.CompareTo(b.face) : a.light.CompareTo(b.light);
            }
            private Job Next(int frame, int budget)
            {
                ordered.Clear();
                for (int i = 1; i < pending.Count; i++) ordered.Add(pending[i]);
                ordered.Sort(Oldest);
                int slots = budget - jobs.Count - 1;
                for (int i = 0; i < ordered.Count; i++)
                {
                    int future = Math.Max(0, ordered[i].since + AshfoxSdkTuning.MaxAge - 1 - frame);
                    if (i + 1 > slots + future * budget && Oldest(ordered[0], pending[0]) < 0)
                        return ordered[0];
                }
                return pending[0];
            }
            public List<Job> Plan(int frame, int budget)
            {
                jobs.Clear();
                pending.Clear();
                foreach (var entry in cubes)
                {
                    var cube = entry.Value;
                    for (int face = 0; face < Count; face++)
                        if ((cube.dirty & (1 << face)) != 0)
                            pending.Add(new Job { light = entry.Key, face = face, since = cube.since[face],
                                activating = cube.missing != 0, staticDirty = (cube.statics & (1 << face)) != 0 });
                }
                pending.Sort((a,b) => a.activating == b.activating ? Oldest(a,b) : b.activating.CompareTo(a.activating));
                while (jobs.Count < budget && pending.Count > 0)
                {
                    var next = Next(frame, budget);
                    pending.Remove(next);
                    jobs.Add(next);
                }
                return jobs;
            }
            public void Complete(Job job, int frame)
            {
                if (!cubes.TryGetValue(job.light, out var cube)) return;
                int keep = ~(1 << job.face);
                cube.dirty &= keep;
                cube.statics &= keep;
                bool incomplete = cube.missing != 0;
                cube.missing &= keep;
                if (incomplete && cube.missing == 0) cube.ready = frame;
            }
            public float Fade(int id, int frame) =>
                cubes.TryGetValue(id, out var cube) && cube.missing == 0
                    ? Mathf.Clamp01((frame - cube.ready + 1f) / AshfoxSdkTuning.FadeFrames) : 0f;
        }
