        private ResolvedCamera _camera;
        private Transform _subject;
        internal bool HasLens => _camera != null;
        internal bool HasDof => HasLens && _camera.maxCocPx > 0 && _tier.dofTaps > 0;
        internal bool HasVolume => _tier.volumetricScale > 0 && Look != null;

        /// <summary>Use a validated record from ResolvedCamera.Parse or FromGlb.
        /// Install AshfoxVolumeFeature on the URP renderer and call runtime.Update each frame.</summary>
        public void SetCamera(ResolvedCamera camera, Transform subject = null)
        {
            if (_disposed) throw new ObjectDisposedException(nameof(AshfoxWorldHandle));
            _camera = camera ?? throw new ArgumentNullException(nameof(camera));
            _subject = subject;
            foreach (var view in _views.Values) view.ResetLens();
            BindGrade();
        }

        public void ApplyGlbCamera(byte[] glb, Transform subject = null) =>
            SetCamera(ResolvedCamera.FromGlb(glb), subject);

        private Vector4 Focus(Camera camera)
        {
            if (_camera.focus == "auto_center") return new Vector4(0.5f, 0.5f, 1, 0);
            if (_camera.focus == "subject" && _subject != null)
            {
                var uv = camera.WorldToViewportPoint(_subject.position);
                if (uv.z > 0 && uv.x >= 0 && uv.x <= 1 && uv.y >= 0 && uv.y <= 1)
                    return new Vector4(uv.x, uv.y, 1, 0);
            }
            return new Vector4(0, 0, 0, _camera.distance);
        }

        internal CameraFrame PrepareLens(Camera camera, int width, int height)
        {
            var frame = _views[camera].Lens;
            frame.Configure(_camera, _tier, width, height, Focus(camera));
            return frame;
        }

        internal sealed class CameraFrame : IDisposable
        {
            internal sealed class History : IDisposable
            {
                private readonly UnityEngine.Rendering.RTHandle[] targets = new UnityEngine.Rendering.RTHandle[2];
                private int index;
                internal bool valid;
                internal UnityEngine.Rendering.RTHandle Previous => targets[index];
                internal UnityEngine.Rendering.RTHandle Advance()
                {
                    index = 1 - index;
                    if (targets[index] == null)
                        targets[index] = UnityEngine.Rendering.RTHandles.Alloc(1, 1,
                            colorFormat: UnityEngine.Experimental.Rendering.GraphicsFormat.R32_SFloat);
                    valid = true;
                    return targets[index];
                }
                public void Dispose()
                {
                    targets[0]?.Release();
                    targets[1]?.Release();
                    targets[0] = targets[1] = null;
                    valid = false;
                }
            }

            internal readonly History exposure = new History(), focus = new History();
            // Bind transient inputs on separate materials. Recorded draws may execute
            // after later stages have changed their texture bindings.
            private readonly Material[] materials = new Material[7];
            private Vector4 meter, range, frame, focusUv, optics;
            private float fieldScale;
            private Vector4[] disc;

            internal Material MaterialFor(int stage)
            {
                var material = materials[stage];
                if (material == null)
                    materials[stage] = material = new Material(Shader.Find("Hidden/Ashfox/Camera"));
                material.SetVector("_Meter", meter);
                material.SetVector("_Exposure", range);
                material.SetVector("_Frame", frame);
                material.SetVector("_Focus", focusUv);
                material.SetVector("_Lens", optics);
                material.SetFloat("_FieldScale", fieldScale);
                if (stage == 2)
                {
                    material.SetFloat("_Taps", discTaps);
                    material.SetVectorArray("_Disc", disc);
                }
                return material;
            }
            internal int meterWidth, meterHeight, fieldWidth, fieldHeight;
            internal bool automatic, tracking;
            private readonly Camera camera;
            private readonly float originalFov;
            private int discTaps;

            internal CameraFrame(Camera camera)
            {
                this.camera = camera;
                originalFov = camera.fieldOfView;
            }

            internal void ApplyFov(float fov) => camera.fieldOfView = fov;
            internal void Reset() => exposure.valid = focus.valid = false;

            internal void Configure(ResolvedCamera lens, AshfoxSdkTuning.Tier tier, int w, int h, Vector4 uv)
            {
                var e = lens.exposure;
                automatic = e.mode == "auto";
                tracking = uv.z > 0;
                if (!tracking) focus.valid = false;
                meterWidth = Math.Max(1, (int)(w * tier.exposureMeterScale));
                meterHeight = Math.Max(1, (int)(h * tier.exposureMeterScale));
                fieldWidth = Math.Max(1, (int)(w * tier.dofScale));
                fieldHeight = Math.Max(1, (int)(h * tier.dofScale));
                meter = new Vector4(meterWidth, meterHeight,
                    e.metering == "center_weighted" ? 1 : 0, automatic ? 1 : 0);
                range = new Vector4((float)e.minEv, (float)e.maxEv,
                    (float)Math.Min(float.MaxValue, e.brightenEvPerSec), (float)Math.Min(float.MaxValue, e.darkenEvPerSec));
                frame = new Vector4(w, h, Time.deltaTime, (float)e.targetEv);
                focusUv = uv;
                const float sensor = 0.024f;
                float focal = sensor / (2 * (float)Math.Tan(lens.fov * Math.PI / 360));
                optics = new Vector4(focal, lens.aperture, h / sensor, lens.maxCocPx * (h / 1080f));
                fieldScale = tier.dofScale;
                if (tier.dofTaps != discTaps) SetDisc(tier.dofTaps);
            }

            private void SetDisc(int taps)
            {
                discTaps = taps;
                if (taps == 0) return;
                // Unity fixes a vector array's length at first upload, including after tier changes.
                disc = new Vector4[AshfoxSdkTuning.MaxDofTaps];
                double golden = Math.PI * (3 - Math.Sqrt(5));
                for (int i = 0; i < taps; i++)
                {
                    float r = (float)Math.Sqrt((i + 0.5) / taps);
                    disc[i] = new Vector4(r * (float)Math.Cos(i * golden), r * (float)Math.Sin(i * golden), r, 0);
                }
            }

            public void Dispose()
            {
                if (camera != null) camera.fieldOfView = originalFov;
                exposure.Dispose();
                focus.Dispose();
                foreach (var material in materials)
                    if (material != null) UnityEngine.Object.Destroy(material);
            }
        }
