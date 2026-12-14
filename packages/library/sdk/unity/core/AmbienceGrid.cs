    internal sealed class AmbienceGrid
    {
        // Bound fanout even for global beds. Large entries use coarser cells.
        private sealed class Grid<T>
        {
            private readonly Dictionary<(int level, long x, long z), List<T>> cells =
                new Dictionary<(int, long, long), List<T>>();
            private readonly List<int> levels = new List<int>();

            private static long Cell(double n, double size) =>
                (long)Math.Max(int.MinValue, Math.Min(int.MaxValue, Math.Floor(n / size)));

            public void Add(AmbienceMath.Point min, AmbienceMath.Point max, double radius, T item)
            {
                double size = 32;
                int level = 0;
                while (size < double.MaxValue && (max.x-min.x+2*radius > size*8 || max.z-min.z+2*radius > size*8))
                {
                    size *= 2;
                    level++;
                }
                if (!levels.Contains(level)) levels.Add(level);
                for (long x = Cell(min.x-radius, size); x <= Cell(max.x+radius, size); x++)
                    for (long z = Cell(min.z-radius, size); z <= Cell(max.z+radius, size); z++)
                    {
                        var key = (level, x, z);
                        if (!cells.TryGetValue(key, out var list)) cells.Add(key, list = new List<T>());
                        list.Add(item);
                    }
            }

            public void Query(AmbienceMath.Point p, List<T> result)
            {
                result.Clear();
                foreach (var level in levels)
                {
                    double size = 32 * Math.Pow(2, level);
                    if (cells.TryGetValue((level, Cell(p.x, size), Cell(p.z, size)), out var list))
                        result.AddRange(list);
                }
            }
        }

        internal sealed class Track
        {
            internal readonly string sound;
            internal readonly int key, room, mask;
            internal readonly bool bed, rainBed;
            internal readonly double inner, outer, gain, rain, wind, minInterval, maxInterval;
            internal readonly AmbienceMath.Point min, max;
            private readonly AmbienceMath.Point[] path;
            private readonly (AmbienceMath.Point normal, double offset)[] planes;

            internal Track(Dictionary<string, object> source, Dictionary<string, object> layer, int key)
            {
                this.key = key;
                sound = (string)layer["sound"];
                inner = (double)layer["innerRadius"];
                outer = (double)layer["outerRadius"];
                gain = (double)source["gainScale"] * (double)layer["gain"];
                mask = (int)(double)source["stageMask"] & (int)(double)layer["stageMask"];
                rain = (double)layer["rainCoupling"];
                wind = (double)layer["windCoupling"];
                if (layer.TryGetValue("intervalS", out var raw))
                {
                    var interval = (List<object>)raw;
                    minInterval = (double)interval[0];
                    maxInterval = (double)interval[1];
                }
                bed = !source.ContainsKey("shape");
                room = bed ? -1 : (int)(double)source["enclosure"];
                rainBed = bed && (string)source["region"] == AmbienceMath.RainRegion;
                if (bed)
                    planes = ((List<object>)source["clipPlanes"]).ConvertAll(v =>
                        (AmbienceMath.Point.Read(v), (double)((List<object>)v)[3])).ToArray();
                if (source.TryGetValue("points", out var points))
                {
                    path = ((List<object>)points).ConvertAll(AmbienceMath.Point.Read).ToArray();
                    min = max = path[0];
                    foreach (var p in path) { min = min.Min(p); max = max.Max(p); }
                }
                else if (source.TryGetValue("position", out var point))
                    min = max = AmbienceMath.Point.Read(point);
                else
                {
                    min = AmbienceMath.Point.Read(source["min"]);
                    max = AmbienceMath.Point.Read(source["max"]);
                }
            }

            internal bool Contains(AmbienceMath.Point p)
            {
                if (!min.Contains(max, p)) return false;
                foreach (var plane in planes)
                    if (plane.normal.Dot(p) > plane.offset + 1e-8) return false;
                return true;
            }

            internal AmbienceMath.Point Position(AmbienceMath.Point p) => bed ? p :
                path == null ? p.Max(min).Min(max) : AmbienceMath.Project(p, path).closest;
        }

        private readonly Grid<int> rooms = new Grid<int>();
        private readonly Grid<Track> sources = new Grid<Track>();
        private readonly List<int> nearby = new List<int>();
        private readonly List<Track> tracks = new List<Track>();
        private readonly AmbienceMath.Boundary[] boundaries;
        private readonly (AmbienceMath.Point min, AmbienceMath.Point max, string space)[] boxes;

        internal AmbienceGrid(Dictionary<string, object> section)
        {
            var enclosures = (List<object>)section["enclosures"];
            boundaries = new AmbienceMath.Boundary[enclosures.Count];
            boxes = new (AmbienceMath.Point, AmbienceMath.Point, string)[enclosures.Count];
            for (int i = 0; i < enclosures.Count; i++)
            {
                var e = (Dictionary<string, object>)enclosures[i];
                var min = AmbienceMath.Point.Read(e["min"]);
                var max = AmbienceMath.Point.Read(e["max"]);
                boxes[i] = (min, max, (string)e["space"]);
                rooms.Add(min, max, 0, i);
                boundaries[i] = new AmbienceMath.Boundary((double)e["openness"],
                    ((List<object>)e["adjacent"]).ConvertAll(n => (int)(double)n).ToArray());
            }
            var presets = (Dictionary<string, object>)section["presets"];
            int serial = 0;
            var beds = new Dictionary<object, int>();
            foreach (var group in new[] { "emitters", "beds" })
                foreach (Dictionary<string, object> source in (List<object>)section[group])
                {
                    var preset = (Dictionary<string, object>)presets[(string)source["preset"]];
                    foreach (Dictionary<string, object> layer in (List<object>)preset["layers"])
                    {
                        if (!beds.TryGetValue(layer, out int key)) key = serial++;
                        var track = new Track(source, layer, key);
                        if (track.bed) beds[layer] = key;
                        sources.Add(track.min, track.max, track.bed ? 0 : track.outer, track);
                    }
                }
        }

        internal int RoomAt(AmbienceMath.Point p)
        {
            rooms.Query(p, nearby);
            int room = -1;
            foreach (var i in nearby)
                if ((room < 0 || i < room) && boxes[i].min.Contains(boxes[i].max, p)) room = i;
            return room;
        }

        internal string Space(int room) => room < 0 ? "outdoor" : boxes[room].space;

        internal AmbienceMath.Occlusion Filter(int room, Track track) => track.bed
            ? AmbienceMath.Bed(room < 0 ? (double?)null : boundaries[room].openness)
            : AmbienceMath.Cross(room, track.room, boundaries);

        internal readonly struct Choice
        {
            internal readonly Track track;
            internal readonly double gain, priority;
            internal Choice(Track track, double gain, double priority)
            {
                this.track = track;
                this.gain = gain;
                this.priority = priority;
            }
        }

        private readonly Dictionary<int, Choice> best = new Dictionary<int, Choice>();
        private readonly List<Choice> ranked = new List<Choice>();

        internal List<Choice> Rank(AmbienceMath.Point eye, int room, int mask, double rain, double wind)
        {
            best.Clear();
            Collect(eye, false);
            if (room >= 0)
            {
                var box = boxes[room];
                Collect(new AmbienceMath.Point(box.min.x - 0.001, eye.y, eye.z), true);
                Collect(new AmbienceMath.Point(box.max.x + 0.001, eye.y, eye.z), true);
                Collect(new AmbienceMath.Point(eye.x, eye.y, box.min.z - 0.001), true);
                Collect(new AmbienceMath.Point(eye.x, eye.y, box.max.z + 0.001), true);
            }
            ranked.Clear();
            foreach (var choice in best.Values) ranked.Add(choice);
            ranked.Sort((a,b) => a.priority == b.priority ? a.track.key.CompareTo(b.track.key) :
                b.priority.CompareTo(a.priority));
            return ranked;

            void Collect(AmbienceMath.Point probe, bool exterior)
            {
                sources.Query(probe, tracks);
                foreach (var track in tracks)
                {
                    if ((track.mask & mask) == 0 || (track.bed ? !track.Contains(probe) : exterior)) continue;
                    var delta = eye - track.Position(eye);
                    double distance = Math.Sqrt(delta.Dot(delta));
                    double weather = rain * track.rain + wind * track.wind;
                    double gain = track.gain * (track.rainBed ? rain : 1) * (1 + weather) *
                        AmbienceMath.DistanceGain(distance, track.inner, track.outer);
                    double score = AmbienceMath.Priority(gain * Filter(room, track).gain, distance,
                        track.outer, room == track.room, weather > 0, track.bed);
                    if (score > 0 && (!best.TryGetValue(track.key, out var old) || score > old.priority))
                        best[track.key] = new Choice(track, gain, score);
                }
            }
        }
    }
