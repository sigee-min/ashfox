    // Keep the mixer in wire precision until submitting a voice to Unity.
    internal static class AmbienceMath
    {
        // @ashfox:ambience-tuning

        internal readonly struct Point
        {
            internal readonly double x, y, z;
            internal Point(double x, double y, double z) { this.x = x; this.y = y; this.z = z; }
            internal static Point Read(object raw)
            {
                var p = (List<object>)raw;
                return new Point((double)p[0], (double)p[1], (double)p[2]);
            }
            public static Point operator -(Point a, Point b) => new Point(a.x-b.x, a.y-b.y, a.z-b.z);
            internal double Dot(Point p) => x*p.x + y*p.y + z*p.z;
            internal Point Min(Point b) => new Point(Math.Min(x,b.x), Math.Min(y,b.y), Math.Min(z,b.z));
            internal Point Max(Point b) => new Point(Math.Max(x,b.x), Math.Max(y,b.y), Math.Max(z,b.z));
            internal bool Contains(Point high, Point p) =>
                x <= p.x && p.x <= high.x && y <= p.y && p.y <= high.y && z <= p.z && p.z <= high.z;
        }

        internal readonly struct Boundary
        {
            internal readonly double openness;
            internal readonly int[] adjacent;
            internal Boundary(double openness, int[] adjacent)
            {
                this.openness = Unit(openness);
                this.adjacent = adjacent;
            }
        }

        internal readonly struct Occlusion
        {
            internal readonly double gainDb, gain, lowPassHz;
            internal Occlusion(double closed, double db, double hz)
            {
                double s = Unit(closed);
                gainDb = db * s;
                gain = gainDb <= -120 ? 0 : Math.Pow(10, gainDb / 20);
                lowPassHz = unoccludedLpfHz * Math.Pow(hz / unoccludedLpfHz, s);
            }
        }

        private static double Unit(double n) => Math.Max(0, Math.Min(1, n));

        internal static double DistanceGain(double d, double inner, double outer)
        {
            if (d <= inner) return 1;
            if (outer <= inner || d >= outer) return 0;
            double t = (d - inner) / (outer - inner);
            return Math.Pow(1 - t*t*(3 - 2*t), distanceRolloffPower);
        }

        internal static (Point closest, double distance, int segmentIndex, double t) Project(Point p, Point[] path)
        {
            if (path.Length == 0) return (default, double.PositiveInfinity, 0, 0);
            var best = path[0];
            var first = p - best;
            double squared = first.Dot(first), fraction = 0;
            int segment = 0;
            for (int i = 0; i + 1 < path.Length; i++)
            {
                var start = path[i];
                var edge = path[i+1] - start;
                double length = edge.Dot(edge);
                double t = length > 1e-12 ? Unit((p-start).Dot(edge)/length) : 0;
                var candidate = new Point(start.x + t*edge.x, start.y + t*edge.y, start.z + t*edge.z);
                var delta = p - candidate;
                double d = delta.Dot(delta);
                if (i > 0 && d >= squared) continue;
                squared = d;
                best = candidate;
                segment = i;
                fraction = t;
            }
            return (best, Math.Sqrt(squared), segment, fraction);
        }

        internal static Occlusion Bed(double? open) =>
            new Occlusion(1 - (open ?? 1), indoorOutdoorBedAttenDb, indoorOutdoorBedLpfHz);

        internal static Occlusion Cross(int listener, int emitter, Boundary[] rooms)
        {
            if (listener == emitter) return Bed(null);
            if (listener < 0 || emitter < 0)
                return Direct(rooms[Math.Max(listener, emitter)].openness);
            var a = rooms[listener];
            var b = rooms[emitter];
            if (Array.IndexOf(a.adjacent, emitter) >= 0 || Array.IndexOf(b.adjacent, listener) >= 0)
                return Direct((a.openness + b.openness) * 0.5);
            return new Occlusion(1 - 0.5 * Math.Min(a.openness, b.openness),
                indirectEnclosureAttenDb, indirectEnclosureLpfHz);
        }

        private static Occlusion Direct(double open) =>
            new Occlusion(1 - open, crossEnclosureAttenDb, crossEnclosureLpfHz);

        internal static double Crossfade(double dt, double seconds = crossfadeSeconds) =>
            dt <= 0 ? 0 : seconds <= 0 ? 1 : 1 - Math.Exp(-dt / seconds);

        internal static double Priority(double gain, double distance, double radius, bool same, bool weather, bool bed)
        {
            if (gain <= audibleGainFloor) return 0;
            double proximity = radius > 0 ? Unit(1 - distance / radius) : 1;
            double score = gain * (0.65 + 0.35 * proximity);
            if (same) score += enclosurePriorityBonus;
            if (weather) score += weatherPriorityBonus;
            return Math.Max(0, score - (bed ? 0.05 : 0));
        }
    }
