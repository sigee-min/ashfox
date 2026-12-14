        private static string AmbientShapeError(Dictionary<string, object> row, string label)
        {
            bool point = (string)row["shape"] == "point";
            bool radius = Array.IndexOf(RadiusPresets, (string)row["preset"]) >= 0;
            if (radius != row.ContainsKey("radius") || (radius && !point))
                return label + " invalid radius for preset";
            if (point != row.ContainsKey("position") || point == row.ContainsKey("min") || point == row.ContainsKey("max"))
                return label + " fields inconsistent with shape";
            if (point) return null;
            var min = (List<object>)row["min"];
            var max = (List<object>)row["max"];
            for (int axis = 0; axis < 3; axis++)
                if ((double)min[axis] > (double)max[axis]) return label + " min exceeds max";
            return null;
        }

        private static string AmbientError(Dictionary<string, object> life)
        {
            string path = "worldState.life.";
            var emitters = (List<object>)life["ambientEmitters"];
            life.TryGetValue("ambientPresets", out object raw);
            var presets = (Dictionary<string, object>)raw;
            if (presets == null) return emitters.Count == 0 ? null : path + "ambientPresets required";
            foreach (var pair in presets)
            {
                string label = path + "ambientPresets." + pair.Key;
                if (Array.IndexOf(AmbientIds, pair.Key) < 0) return label + " unknown preset";
                string violation = RecordError(pair.Value, AmbientPreset, label, true);
                if (violation != null) return violation;
            }
            for (int i = 0; i < emitters.Count; i++)
            {
                string label = path + "ambientEmitters[" + i + "]";
                string violation = RecordError(emitters[i], AmbientEmitter, label, true);
                if (violation != null) return violation;
                var row = (Dictionary<string, object>)emitters[i];
                if ((double)row["stageMask"] > 15) return label + ".stageMask exceeds 15";
                if (!presets.ContainsKey((string)row["preset"])) return label + " missing preset";
                violation = AmbientShapeError(row, label);
                if (violation != null) return violation;
            }
            return null;
        }
