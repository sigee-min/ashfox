        private AshfoxRuntime _audio;
        private AmbienceGrid _soundGrid;
        private float _maxWind = 1;
        private double _soundTime, _nextRank;
        private int _listenerRoom = -1;
        private readonly Dictionary<int, double> _nextShot = new Dictionary<int, double>();
        private readonly Dictionary<int, Voice> _voices = new Dictionary<int, Voice>();
        private readonly List<int> _finished = new List<int>();
        private readonly List<AmbienceGrid.Choice> _pending = new List<AmbienceGrid.Choice>();
        private UnityEngine.Audio.AudioMixerGroup _output;
        private Dictionary<string, UnityEngine.Audio.AudioMixerSnapshot> _snapshots;

        private sealed class Voice
        {
            internal AmbienceGrid.Choice choice;
            internal AudioSource source;
            internal AudioLowPassFilter filter;
            internal double end = double.PositiveInfinity;
        }

        internal void BindAmbience(AshfoxRuntime runtime, object section)
        {
            _audio = runtime;
            _soundGrid = new AmbienceGrid((Dictionary<string, object>)section);
            var weather = Manifest.worldState?.weatherPresets;
            if (weather != null)
                foreach (var preset in weather) _maxWind = Math.Max(_maxWind, preset.windSpeed);
        }

        /// <summary>Route through a dedicated mixer with reverb snapshots named for each
        /// AcousticSpace, including the dry outdoor snapshot. Register layer clips on the runtime.</summary>
        public void ConfigureAmbienceMixer(UnityEngine.Audio.AudioMixerGroup output)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(AshfoxWorldHandle));
            if (output == null) throw new ArgumentNullException(nameof(output));
            var snapshots = new Dictionary<string, UnityEngine.Audio.AudioMixerSnapshot>();
            foreach (string space in AmbienceMath.Spaces)
            {
                var snapshot = output.audioMixer.FindSnapshot(space);
                if (snapshot == null) throw new ArgumentException("Missing acoustic snapshot " + space);
                snapshots.Add(space, snapshot);
            }
            RestoreMixer();
            _output = output;
            _snapshots = snapshots;
            foreach (var voice in _voices.Values) voice.source.outputAudioMixerGroup = output;
            if (_soundGrid != null) TransitionRoom(_listenerRoom);
        }

        private void TransitionRoom(int room)
        {
            _listenerRoom = room;
            _snapshots?[_soundGrid.Space(room)].TransitionTo((float)AmbienceMath.crossfadeSeconds);
        }

        private void RestoreMixer()
        {
            if (_output != null && _soundGrid != null) TransitionRoom(-1);
            _snapshots = null;
            _output = null;
        }

        private void ReleaseVoice(int key)
        {
            _audio.ReturnAudioSource(_voices[key].source);
            _voices.Remove(key);
        }

        private void Silence()
        {
            foreach (var voice in _voices.Values) _audio.ReturnAudioSource(voice.source);
            _voices.Clear();
            _pending.Clear();
        }

        private void DisposeAmbience()
        {
            Silence();
            _nextShot.Clear();
            RestoreMixer();
            _soundGrid = null;
            _audio = null;
        }

        private static float VoiceGain(AmbienceGrid.Choice choice, AmbienceMath.Occlusion occlusion) =>
            (float)(choice.gain * occlusion.gain);

        private void StartVoice(AmbienceGrid.Choice choice, AmbienceMath.Point eye)
        {
            var track = choice.track;
            var clip = _audio.AmbienceClip(track.sound);
            if (clip == null) return;
            var source = _audio.RentAudioSource();
            source.outputAudioMixerGroup = _output;
            source.spatialBlend = track.bed ? 0 : 1;
            // Attenuation is already in the score. Stay inside the unity gain region.
            source.maxDistance = Math.Max(1, (float)track.outer);
            source.minDistance = source.maxDistance;
            source.dopplerLevel = 0;
            source.clip = clip;
            source.loop = track.maxInterval == 0;
            var occlusion = _soundGrid.Filter(_listenerRoom, track);
            source.volume = source.loop ? 0 : VoiceGain(choice, occlusion);
            var filter = source.GetComponent<AudioLowPassFilter>() ?? source.gameObject.AddComponent<AudioLowPassFilter>();
            filter.enabled = true;
            filter.cutoffFrequency = (float)occlusion.lowPassHz;
            var voice = new Voice { choice = choice, source = source, filter = filter };
            _voices.Add(track.key, voice);
            PositionVoice(voice, eye);
            source.Play();
            if (!source.loop)
                _nextShot[track.key] = _soundTime + clip.length +
                    UnityEngine.Random.Range((float)track.minInterval, (float)track.maxInterval);
        }

        private void PositionVoice(Voice voice, AmbienceMath.Point eye)
        {
            var track = voice.choice.track;
            var point = track.Position(eye);
            var local = AshfoxGltfSpace.ToUnity(new Vector3((float)point.x, (float)point.y, (float)point.z));
            voice.source.transform.position = Root.transform.TransformPoint(local);
        }

        private void MoveVoice(Voice voice, AmbienceMath.Point eye, double dt)
        {
            PositionVoice(voice, eye);
            var occlusion = _soundGrid.Filter(_listenerRoom, voice.choice.track);
            float alpha = (float)AmbienceMath.Crossfade(dt);
            voice.filter.cutoffFrequency = Mathf.Lerp(voice.filter.cutoffFrequency, (float)occlusion.lowPassHz, alpha);
            bool fading = !double.IsInfinity(voice.end);
            float gain = fading ? 0 : VoiceGain(voice.choice, occlusion);
            if (fading && dt > 0) alpha = (float)(dt / (voice.end - _soundTime + dt));
            voice.source.volume = Mathf.Lerp(voice.source.volume, gain, alpha);
        }

        private void SelectVoices(List<AmbienceGrid.Choice> ranked)
        {
            int limit = _tier.ambientVoicesMax;
            _pending.Clear();
            foreach (var voice in _voices.Values)
                voice.end = Math.Min(voice.end, _soundTime + AmbienceMath.crossfadeSeconds);
            foreach (var choice in ranked)
            {
                int key = choice.track.key;
                if (_voices.TryGetValue(key, out var voice))
                {
                    voice.choice = choice;
                    voice.end = double.PositiveInfinity;
                }
                else
                {
                    if (_nextShot.TryGetValue(key, out var when) && when > _soundTime) continue;
                    if (_audio.AmbienceClip(choice.track.sound) == null) continue;
                    _pending.Add(choice);
                }
                if (--limit == 0) break;
            }
            _finished.Clear();
            foreach (var pair in _voices)
                if (!double.IsInfinity(pair.Value.end)) _finished.Add(pair.Key);
            int excess = Math.Max(0, _voices.Count - _tier.ambientVoicesMax);
            for (int i = 0; i < excess; i++) ReleaseVoice(_finished[i]);
            int swaps = _voices.Count + _pending.Count - _tier.ambientVoicesMax;
            for (int i = 0; i < swaps; i++)
            {
                var outgoing = _voices[_finished[excess+i]];
                outgoing.end = Math.Min(outgoing.end, _soundTime + AmbienceMath.crossfadeSeconds*(i+1)/(2*swaps));
            }
        }

        internal void UpdateAmbience(float dt, Vector3? listener)
        {
            if (_soundGrid == null) return;
            if (!listener.HasValue || !Root.activeInHierarchy)
            {
                Silence();
                _nextRank = 0;
                if (_listenerRoom >= 0) TransitionRoom(-1);
                return;
            }
            var local = Root.transform.InverseTransformPoint(listener.Value);
            var eye = new AmbienceMath.Point(AshfoxGltfSpace.ToGltfX(local.x), local.y, local.z);
            _soundTime += Math.Max(0, dt);
            int room = _soundGrid.RoomAt(eye);
            if (room != _listenerRoom) TransitionRoom(room);
            _finished.Clear();
            foreach (var pair in _voices)
                if (!pair.Value.source.isPlaying || _soundTime >= pair.Value.end) _finished.Add(pair.Key);
            foreach (int key in _finished) ReleaseVoice(key);
            if (_soundTime >= _nextRank)
            {
                _nextRank = (_soundTime - _nextRank >= 0.25 ? _soundTime : _nextRank) + 0.25;
                var choices = _soundGrid.Rank(eye, room, AshfoxWorldWire.StageMask(ActiveTimeStage),
                    _wetRainIntensity, _windSpeed / _maxWind);
                SelectVoices(choices);
            }
            int count = Math.Min(_pending.Count, _tier.ambientVoicesMax - _voices.Count);
            for (int i = 0; i < count; i++) StartVoice(_pending[i], eye);
            if (count > 0) _pending.RemoveRange(0, count);
            foreach (var voice in _voices.Values) MoveVoice(voice, eye, dt);
        }
