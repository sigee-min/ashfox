        internal static readonly Dictionary<Camera, AshfoxWorldHandle> VolumeWorlds =
            new Dictionary<Camera, AshfoxWorldHandle>();
        internal AshfoxSdkTuning.Tier SsrTier => _tier;
        internal float VolumeScale => _tier.volumetricScale;
        private Vector4[] _haloPositions, _haloColors;

        private void BindVolume(Camera camera)
        {
            if (_waterRenderers.Count > 0) UpdateUnderwaterOptics(camera, ResolveWaterYAt(camera.transform.position));
            if (HasVolume || HasLens || _tier.ssrScale > 0)
                VolumeWorlds[camera] = this;
            else ForgetVolume(camera);
        }

        private void ForgetVolume(Camera camera)
        {
            if (VolumeWorlds.TryGetValue(camera, out var owner) && owner == this)
                VolumeWorlds.Remove(camera);
        }

        internal void PrepareVolume(Material material)
        {
            var tuning = AshfoxSdkTuning.VOLUMETRIC;
            if (_haloPositions == null)
            {
                _haloPositions = new Vector4[AshfoxSdkTuning.MaxHalos];
                _haloColors = new Vector4[AshfoxSdkTuning.MaxHalos];
            }
            int count = 0;
            foreach (var light in _pool)
            {
                if (count == _tier.haloLightsMax) break;
                if (!light.isActiveAndEnabled) continue;
                var p = light.transform.position;
                float radius = Mathf.Min(light.range, tuning.haloRadiusMaxM);
                _haloPositions[count] = new Vector4(p.x, p.y, p.z, radius);
                _haloColors[count++] = light.color.linear * light.intensity;
            }
            material.SetInt("_HaloCount", count);
            material.SetVectorArray("_HaloPositions", _haloPositions);
            material.SetVectorArray("_HaloColors", _haloColors);
            material.SetInt("_Steps", _tier.volumetricSteps);
            material.SetVector("_Fog", new Vector4(ResolveActiveTimeStage().fogDensity *
                ActiveWeatherFogMultiplier() * tuning.extinctionScale, Look.fogHeightFalloff,
                tuning.anisotropy, _tier.csmMaxFar));
            material.SetFloat("_Jitter", (Time.frameCount % tuning.jitterSequenceLength) /
                (float)tuning.jitterSequenceLength);
        }
