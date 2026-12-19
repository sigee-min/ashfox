        private static string AmbientShapeError(Dictionary<string, object> row, Dictionary<string, object> effect, string label)
        {
            bool point = (string)row["shape"] == "point";
            bool radius = effect.ContainsKey("requiresRadius") ? (bool)effect["requiresRadius"] : Array.IndexOf(RadiusPresets, (string)row["preset"]) >= 0;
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
                string violation = RecordError(pair.Value, AmbientPreset, label, true);
                if (violation != null) return violation;
                var effect = (Dictionary<string, object>)pair.Value;
                if (Array.IndexOf(AmbientIds, pair.Key) < 0 || effect.ContainsKey("condition") ||
                    effect.ContainsKey("initSpeedY") || effect.ContainsKey("spreadSpeed") || effect.ContainsKey("requiresRadius"))
                    if (!effect.ContainsKey("initSpeedY") || !effect.ContainsKey("spreadSpeed") || !effect.ContainsKey("requiresRadius"))
                        return label + " incomplete effect";
            }
            for (int i = 0; i < emitters.Count; i++)
            {
                string label = path + "ambientEmitters[" + i + "]";
                string violation = RecordError(emitters[i], AmbientEmitter, label, true);
                if (violation != null) return violation;
                var row = (Dictionary<string, object>)emitters[i];
                if ((double)row["stageMask"] > 15) return label + ".stageMask exceeds 15";
                if (!presets.ContainsKey((string)row["preset"])) return label + " missing preset";
                violation = AmbientShapeError(row, (Dictionary<string, object>)presets[(string)row["preset"]], label);
                if (violation != null) return violation;
            }
            return null;
        }

        private static string ResponseError(Dictionary<string, object> state, Dictionary<string, object> row, string label)
        {
            if (!row.TryGetValue("response", out object value)) return null;
            string err = RecordError(value, WeatherResponseFields, label, false);
            if (err != null) return err;
            var r = (Dictionary<string, object>)value;
            foreach (var key in r.Keys)
                if (key != "impact" && Array.FindIndex(WeatherResponseFields, f => f.Key == key) < 0)
                    return label + " has unknown field '" + key + "'";
            if (!r.ContainsKey("impact") || (r["impact"] != null && (!(r["impact"] is string imp) || imp.Length == 0)) ||
                (double)r["wetness"] > 1 || (double)r["cloud"] > 1 ||
                (r.ContainsKey("rain") && (double)r["rain"] > 1) ||
                (r.ContainsKey("puddleLevel") && (double)r["puddleLevel"] > 1))
                return label + " invalid response";
            if (!row.TryGetValue("precipPreset", out object effect) || effect == null)
                return r["impact"] == null ? null : label + " impact requires precipitation";
            if (!(effect is string name) || name.Length == 0 || (string)row["precipKind"] == "none")
                return label + " invalid effect";
            if (row.TryGetValue("precipIntensity", out object intensity) && intensity is double n && n == 0) return null;
            if (!state.TryGetValue("life", out object raw) || !(raw is Dictionary<string, object> life) ||
                !life.TryGetValue("ambientPresets", out object values) || !(values is Dictionary<string, object> presets) ||
                !presets.ContainsKey(name) || (r["impact"] != null &&
                    (!(r["impact"] is string id) || id.Length == 0 || !presets.ContainsKey(id))))
                return label + " unresolved effect";
            return null;
        }
