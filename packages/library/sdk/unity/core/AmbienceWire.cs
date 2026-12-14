    internal static class AshfoxAmbienceWire
    {
        // @ashfox:ambience-wire-rules

        private static bool BoxOrdered(Dictionary<string, object> box)
        {
            var min = (List<object>)box["min"];
            var max = (List<object>)box["max"];
            for (int axis = 0; axis < 3; axis++)
                if ((double)min[axis] > (double)max[axis]) return false;
            return true;
        }

        private static bool BoxesOverlap(Dictionary<string, object> a, Dictionary<string, object> b)
        {
            var aMin = (List<object>)a["min"];
            var aMax = (List<object>)a["max"];
            var bMin = (List<object>)b["min"];
            var bMax = (List<object>)b["max"];
            for (int axis = 0; axis < 3; axis++)
                if ((double)aMin[axis] > (double)bMax[axis] || (double)bMin[axis] > (double)aMax[axis]) return false;
            return true;
        }

        private static string EnclosureError(object raw, string label, int index, int total)
        {
            string err = AshfoxWorldWire.RecordError(raw, AmbienceEnclosure, label, true);
            if (err != null) return err;
            var enclosure = (Dictionary<string, object>)raw;
            if (!BoxOrdered(enclosure)) return label + " min must not exceed max";
            if ((double)enclosure["openness"] > 1) return label + ".openness must be in 0..1";
            var seen = new HashSet<double>();
            foreach (object other in (List<object>)enclosure["adjacent"])
            {
                if (!AshfoxWorldWire.Whole(other, 0) || (double)other >= total || (double)other == index)
                    return label + ".adjacent contains an invalid neighbour index";
                if (!seen.Add((double)other)) return label + ".adjacent contains a duplicated index";
            }
            return null;
        }

        private static List<object> Adjacent(object enclosure) =>
            (List<object>)((Dictionary<string, object>)enclosure)["adjacent"];

        private static string EnclosuresError(List<object> enclosures)
        {
            for (int i = 0; i < enclosures.Count; i++)
            {
                string err = EnclosureError(enclosures[i], "ambience.enclosures[" + i + "]", i, enclosures.Count);
                if (err != null) return err;
            }
            for (int i = 0; i < enclosures.Count; i++)
                foreach (double other in Adjacent(enclosures[i]))
                    if (!Adjacent(enclosures[(int)other]).Contains((double)i))
                        return "ambience.enclosures[" + i + "].adjacent is asymmetric";
            return null;
        }

        private static string ShapeError(Dictionary<string, object> emitter, string label)
        {
            string shape = (string)emitter["shape"];
            bool box = shape == "box";
            if (emitter.ContainsKey("position") != (shape == "point") ||
                emitter.ContainsKey("min") != box || emitter.ContainsKey("max") != box ||
                emitter.ContainsKey("points") != (shape == "polyline"))
                return label + " has fields inconsistent with " + shape + " shape";
            if (box && !BoxOrdered(emitter)) return label + " min must not exceed max";
            if (shape == "polyline")
            {
                var points = (List<object>)emitter["points"];
                if (points.Count < 2 || !points.TrueForAll(AshfoxWorldWire.Vec3Ok))
                    return label + ".points must contain at least 2 finite vec3 points";
            }
            return null;
        }

        private static string EmittersError(List<object> emitters, int enclosureCount, Dictionary<string, object> presets, HashSet<string> used)
        {
            for (int i = 0; i < emitters.Count; i++)
            {
                string label = "ambience.emitters[" + i + "]";
                string err = AshfoxWorldWire.RecordError(emitters[i], AmbienceEmitter, label, true);
                if (err != null) return err;
                var emitter = (Dictionary<string, object>)emitters[i];
                if ((double)emitter["stageMask"] > 15) return label + ".stageMask must be in 1..15";
                object enclosure = emitter["enclosure"];
                if (!AshfoxWorldWire.Whole(enclosure, -1) || (double)enclosure >= enclosureCount)
                    return label + ".enclosure must be -1 or a valid enclosure index";
                err = ShapeError(emitter, label);
                if (err != null) return err;
                used.Add((string)emitter["preset"]);
                if (!presets.ContainsKey((string)emitter["preset"])) return "ambience.presets is missing used preset " + emitter["preset"];
            }
            return null;
        }

        private static bool BedClipPlaneOk(object raw)
        {
            return raw is List<object> plane && plane.Count == 4 &&
                plane.TrueForAll(n => AshfoxWorldWire.IsNum(n, out _)) &&
                ((double)plane[0] != 0 || (double)plane[1] != 0 || (double)plane[2] != 0);
        }

        private static string BedsError(List<object> beds, List<object> enclosures, Dictionary<string, object> presets, HashSet<string> used)
        {
            for (int i = 0; i < beds.Count; i++)
            {
                string label = "ambience.beds[" + i + "]";
                string err = AshfoxWorldWire.RecordError(beds[i], AmbienceBed, label, true);
                if (err != null) return err;
                var bed = (Dictionary<string, object>)beds[i];
                if ((double)bed["stageMask"] > 15) return label + ".stageMask must be in 1..15";
                if (!BoxOrdered(bed)) return label + " min must not exceed max";
                var planes = (List<object>)bed["clipPlanes"];
                if (planes.Count > 6 || !planes.TrueForAll(BedClipPlaneOk))
                    return label + ".clipPlanes must contain at most 6 finite planes with nonzero normals";
                used.Add((string)bed["preset"]);
                if (!presets.ContainsKey((string)bed["preset"])) return "ambience.presets is missing used preset " + bed["preset"];
                foreach (Dictionary<string, object> enclosure in enclosures)
                    if (BoxesOverlap(bed, enclosure)) return label + " overlaps indoor ambience.enclosures";
            }
            return null;
        }

        private static string LayerError(object raw, string label)
        {
            string err = AshfoxWorldWire.RecordError(raw, AmbienceLayer, label, true);
            if (err != null) return err;
            var layer = (Dictionary<string, object>)raw;
            if ((double)layer["gain"] > 1) return label + ".gain must be in (0, 1]";
            if ((double)layer["innerRadius"] >= (double)layer["outerRadius"]) return label + ".innerRadius must be less than outerRadius";
            if ((double)layer["stageMask"] > 15) return label + ".stageMask must be in 1..15";
            if (layer.TryGetValue("intervalS", out object interval))
            {
                var values = (List<object>)interval;
                if (values.Count != 2 || !AshfoxWorldWire.IsNum(values[0], out double min) ||
                    !AshfoxWorldWire.IsNum(values[1], out double max) || min <= 0 || min >= max)
                    return label + ".intervalS must be [minS, maxS] with 0 < minS < maxS";
            }
            return null;
        }

        private static string PresetsError(Dictionary<string, object> presets, HashSet<string> used)
        {
            foreach (var preset in presets)
            {
                if (!used.Contains(preset.Key)) return "ambience.presets unknown field " + preset.Key;
                string label = "ambience.presets." + preset.Key;
                string err = AshfoxWorldWire.RecordError(preset.Value, AmbiencePreset, label, true);
                if (err != null) return err;
                var layers = (List<object>)((Dictionary<string, object>)preset.Value)["layers"];
                if (layers.Count == 0) return label + ".layers must not be empty";
                for (int i = 0; i < layers.Count; i++)
                    if ((err = LayerError(layers[i], label + ".layers[" + i + "]")) != null) return err;
            }
            return null;
        }

        internal static string SectionError(object raw)
        {
            string err = AshfoxWorldWire.RecordError(raw, Ambience, "ambience", true);
            if (err != null) return err;
            var section = (Dictionary<string, object>)raw;
            var enclosures = (List<object>)section["enclosures"];
            var presets = (Dictionary<string, object>)section["presets"];
            err = EnclosuresError(enclosures);
            if (err != null) return err;
            var used = new HashSet<string>();
            err = EmittersError((List<object>)section["emitters"], enclosures.Count, presets, used);
            if (err != null) return err;
            err = BedsError((List<object>)section["beds"], enclosures, presets, used);
            if (err != null) return err;
            err = PresetsError(presets, used);
            if (err != null) return err;
            return section.TryGetValue("reverb", out object reverb)
                ? AshfoxWorldWire.RecordError(reverb, AmbienceReverb, "ambience.reverb", true)
                : null;
        }
    }
