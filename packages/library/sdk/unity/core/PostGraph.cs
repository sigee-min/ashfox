    public sealed class AshfoxPostGraph : IDisposable
    {
        public const int ContractVersion = 1;
        public const int MaxExtent = 8192;

        public struct TierSpec
        {
            public bool enabled;
            public float ssrScale;
            public int ssrSteps;
            public float ssrMaxDistM;
            public int gtaoDirs;
            public int gtaoSteps;
            public float gtaoRadiusM;
            public float gtaoPower;
            public int bloomMips;
            public float bloomThreshold;
            public float bloomKnee;
            public float bloomIntensity;
            public float historyAlpha;
            public int budgetMb;
        }

        private static readonly Dictionary<string, TierSpec> Tiers = new Dictionary<string, TierSpec>
        {
            ["ultra"] = new TierSpec { enabled = true, ssrScale = 1f, ssrSteps = 40, ssrMaxDistM = 48f, gtaoDirs = 8, gtaoSteps = 4, gtaoRadiusM = 1.6f, gtaoPower = 1.35f, bloomMips = 5, bloomThreshold = 0.72f, bloomKnee = 0.35f, bloomIntensity = 0.24f, historyAlpha = 0.08f, budgetMb = 160 },
            ["high"] = new TierSpec { enabled = true, ssrScale = 0.5f, ssrSteps = 24, ssrMaxDistM = 32f, gtaoDirs = 6, gtaoSteps = 3, gtaoRadiusM = 1.4f, gtaoPower = 1.3f, bloomMips = 4, bloomThreshold = 0.72f, bloomKnee = 0.35f, bloomIntensity = 0.22f, historyAlpha = 0.1f, budgetMb = 96 },
            ["balanced"] = new TierSpec { enabled = true, ssrScale = 0.5f, ssrSteps = 12, ssrMaxDistM = 24f, gtaoDirs = 4, gtaoSteps = 2, gtaoRadiusM = 1.2f, gtaoPower = 1.25f, bloomMips = 3, bloomThreshold = 0.75f, bloomKnee = 0.35f, bloomIntensity = 0.2f, historyAlpha = 0.12f, budgetMb = 64 },
            ["mobile"] = new TierSpec { enabled = false, ssrScale = 0f, ssrSteps = 0, ssrMaxDistM = 0f, gtaoDirs = 0, gtaoSteps = 0, gtaoRadiusM = 0f, gtaoPower = 1f, bloomMips = 0, bloomThreshold = 1f, bloomKnee = 0.2f, bloomIntensity = 0f, historyAlpha = 0f, budgetMb = 0 },
        };

        private string _tier;
        private int _width;
        private int _height;
        private int _historyRead;
        private bool _historyHasData;
        private bool _disposed;
        private Material _material;
        private RenderTexture _gtaoA;
        private RenderTexture _gtaoB;
        private RenderTexture _historyA;
        private RenderTexture _historyB;
        private RenderTexture[] _bloomDown = Array.Empty<RenderTexture>();
        private RenderTexture[] _bloomUp = Array.Empty<RenderTexture>();

        public AshfoxPostGraph(Shader postShader, string tier = "high")
        {
            _tier = Tiers.ContainsKey(tier ?? "") ? tier : "high";
            if (postShader != null) _material = new Material(postShader) { hideFlags = HideFlags.HideAndDontSave };
        }

        public static string[] ValidateFrameInput(int version, int width, int height, float nearM, float farM, float exposureEv, bool linearColor, string normalSpace)
        {
            var errors = new List<string>();
            if (version != ContractVersion) errors.Add("post.version: unsupported version " + version);
            if (width <= 0 || width > MaxExtent) errors.Add("post.extent: invalid width " + width);
            if (height <= 0 || height > MaxExtent) errors.Add("post.extent: invalid height " + height);
            if (float.IsNaN(nearM) || float.IsInfinity(nearM) || nearM <= 0f) errors.Add("post.depth: invalid nearM");
            if (float.IsNaN(farM) || float.IsInfinity(farM) || farM <= nearM) errors.Add("post.depth: invalid farM");
            if (float.IsNaN(exposureEv) || float.IsInfinity(exposureEv)) errors.Add("post.exposure: exposureEv must be finite");
            if (!linearColor) errors.Add("post.color_space: scene radiance must be linear HDR");
            if (normalSpace != "view") errors.Add("post.normal_space: normal buffer must be view-space");
            return errors.ToArray();
        }

        public static long EstimateTransientBytes(int width, int height, string tier)
        {
            if (!Tiers.TryGetValue(tier ?? "high", out var spec) || !spec.enabled) return 0;
            long w = Math.Max(1, width);
            long h = Math.Max(1, height);
            long hw = Math.Max(1, w / 2);
            long hh = Math.Max(1, h / 2);
            long sw = Math.Max(1, (long)(w * spec.ssrScale));
            long sh = Math.Max(1, (long)(h * spec.ssrScale));
            long total = w * h * 8 + w * h * 4 + hw * hh * 8 + sw * sh * (8 + 4 + 4 * 2 + 8 + 8 * 2);
            long bw = hw;
            long bh = hh;
            for (int i = 0; i < spec.bloomMips; i++)
            {
                total += bw * bh * 8;
                bw = Math.Max(1, bw / 2);
                bh = Math.Max(1, bh / 2);
            }
            return total;
        }

        public void SetTier(string tier)
        {
            if (_disposed || !Tiers.ContainsKey(tier ?? "") || _tier == tier) return;
            _tier = tier;
            ReleaseTargets();
            ResetHistory();
        }

        public void ResetHistory() => _historyHasData = false;

        private static RenderTexture AllocTarget(int w, int h, RenderTextureFormat format)
        {
            var rt = new RenderTexture(w, h, 0, format, RenderTextureReadWrite.Linear)
            {
                filterMode = FilterMode.Bilinear,
                wrapMode = TextureWrapMode.Clamp,
                useMipMap = false,
                autoGenerateMips = false,
                hideFlags = HideFlags.HideAndDontSave,
            };
            rt.Create();
            return rt;
        }

        private void EnsureTargets(int width, int height)
        {
            if (_width == width && _height == height && _gtaoA != null) return;
            ReleaseTargets();
            _width = width;
            _height = height;
            ResetHistory();
            var spec = Tiers[_tier];
            if (!spec.enabled) return;
            int sw = Math.Max(1, (int)(width * spec.ssrScale));
            int sh = Math.Max(1, (int)(height * spec.ssrScale));
            _gtaoA = AllocTarget(sw, sh, RenderTextureFormat.RGHalf);
            _gtaoB = AllocTarget(sw, sh, RenderTextureFormat.RGHalf);
            _historyA = AllocTarget(sw, sh, RenderTextureFormat.ARGBHalf);
            _historyB = AllocTarget(sw, sh, RenderTextureFormat.ARGBHalf);
            _bloomDown = new RenderTexture[spec.bloomMips];
            _bloomUp = new RenderTexture[spec.bloomMips];
            int bw = Math.Max(1, width / 2);
            int bh = Math.Max(1, height / 2);
            for (int i = 0; i < spec.bloomMips; i++)
            {
                _bloomDown[i] = AllocTarget(bw, bh, RenderTextureFormat.ARGBHalf);
                _bloomUp[i] = AllocTarget(bw, bh, RenderTextureFormat.ARGBHalf);
                bw = Math.Max(1, bw / 2);
                bh = Math.Max(1, bh / 2);
            }
        }

        public void Render(
            RenderTexture sceneColor,
            RenderTexture depthNormal,
            RenderTexture materialTex,
            RenderTexture emissiveTex,
            RenderTexture destination,
            Matrix4x4 proj,
            float nearM,
            float farM,
            float exposureEv = 0f,
            bool cameraCut = false,
            bool useGtao = true,
            bool useSsr = true,
            bool useBloom = true,
            bool useAgx = true,
            int debugView = 0)
        {
            if (_disposed || _material == null || sceneColor == null) return;
            var errors = ValidateFrameInput(ContractVersion, sceneColor.width, sceneColor.height, nearM, farM, exposureEv, true, "view");
            if (errors.Length > 0) throw new ArgumentException(string.Join("; ", errors));

            var spec = Tiers[_tier];
            EnsureTargets(sceneColor.width, sceneColor.height);
            _material.SetTexture("_AshfoxDepthNormalTex", depthNormal);
            _material.SetTexture("_AshfoxMaterialTex", materialTex);
            _material.SetTexture("_AshfoxEmissiveTex", emissiveTex);
            _material.SetMatrix("_AshfoxProj", proj);
            _material.SetMatrix("_AshfoxInvProj", proj.inverse);
            _material.SetFloat("_AshfoxExposureMul", Mathf.Pow(2f, exposureEv));
            _material.SetInt("_AshfoxUseGtao", useGtao && spec.enabled ? 1 : 0);
            _material.SetInt("_AshfoxUseSsr", useSsr && spec.enabled ? 1 : 0);
            _material.SetInt("_AshfoxUseBloom", useBloom && spec.enabled ? 1 : 0);
            _material.SetInt("_AshfoxUseAgx", useAgx ? 1 : 0);
            _material.SetInt("_AshfoxDebugView", debugView);

            if (!spec.enabled)
            {
                Graphics.Blit(sceneColor, destination, _material, 6);
                return;
            }

            _material.SetVector("_AshfoxTexelSize", new Vector2(1f / _gtaoA.width, 1f / _gtaoA.height));
            if (useGtao)
            {
                _material.SetInt("_AshfoxDirections", spec.gtaoDirs);
                _material.SetInt("_AshfoxSteps", spec.gtaoSteps);
                _material.SetFloat("_AshfoxRadiusM", spec.gtaoRadiusM);
                _material.SetFloat("_AshfoxPower", spec.gtaoPower);
                Graphics.Blit(sceneColor, _gtaoA, _material, 0);
                _material.SetTexture("_AshfoxGtaoTex", _gtaoA);
                _material.SetVector("_AshfoxAxis", new Vector2(1f, 0f));
                Graphics.Blit(sceneColor, _gtaoB, _material, 1);
                _material.SetTexture("_AshfoxGtaoTex", _gtaoB);
                _material.SetVector("_AshfoxAxis", new Vector2(0f, 1f));
                Graphics.Blit(sceneColor, _gtaoA, _material, 1);
            }

            var readHist = _historyRead == 0 ? _historyA : _historyB;
            var writeHist = _historyRead == 0 ? _historyB : _historyA;
            if (useSsr)
            {
                bool valid = _historyHasData && !cameraCut;
                _material.SetTexture("_AshfoxHistoryTex", readHist);
                _material.SetInt("_AshfoxSsrSteps", spec.ssrSteps);
                _material.SetFloat("_AshfoxMaxDistM", spec.ssrMaxDistM);
                _material.SetFloat("_AshfoxHistoryValid", valid ? 1f : 0f);
                _material.SetFloat("_AshfoxHistoryAlpha", spec.historyAlpha);
                _material.SetInt("_AshfoxUseHistory", 1);
                Graphics.Blit(sceneColor, writeHist, _material, 2);
                _historyRead = 1 - _historyRead;
                _historyHasData = true;
            }

            Texture bloomTex = Texture2D.blackTexture;
            if (useBloom && _bloomDown.Length > 0)
            {
                _material.SetFloat("_AshfoxThreshold", spec.bloomThreshold);
                _material.SetFloat("_AshfoxKnee", spec.bloomKnee);
                Graphics.Blit(sceneColor, _bloomDown[0], _material, 3);
                for (int i = 1; i < _bloomDown.Length; i++)
                {
                    _material.SetTexture("_AshfoxSourceTex", _bloomDown[i - 1]);
                    _material.SetVector("_AshfoxTexelSize", new Vector2(1f / _bloomDown[i - 1].width, 1f / _bloomDown[i - 1].height));
                    Graphics.Blit(sceneColor, _bloomDown[i], _material, 4);
                }
                Texture current = _bloomDown[_bloomDown.Length - 1];
                for (int i = _bloomUp.Length - 2; i >= 0; i--)
                {
                    _material.SetTexture("_AshfoxSourceTex", current);
                    _material.SetTexture("_AshfoxBaseTex", _bloomDown[i]);
                    _material.SetVector("_AshfoxTexelSize", new Vector2(1f / _bloomDown[i + 1].width, 1f / _bloomDown[i + 1].height));
                    Graphics.Blit(sceneColor, _bloomUp[i], _material, 5);
                    current = _bloomUp[i];
                }
                bloomTex = current;
            }

            _material.SetTexture("_AshfoxGtaoTex", _gtaoA);
            _material.SetTexture("_AshfoxSsrTex", writeHist);
            _material.SetTexture("_AshfoxBloomTex", bloomTex);
            _material.SetTexture("_AshfoxHistoryTex", readHist);
            _material.SetFloat("_AshfoxBloomIntensity", spec.bloomIntensity);
            _material.SetFloat("_AshfoxIndirectShare", 0.65f);
            Graphics.Blit(sceneColor, destination, _material, 6);
        }

        private void ReleaseTargets()
        {
            if (_gtaoA != null) { _gtaoA.Release(); UnityEngine.Object.DestroyImmediate(_gtaoA); _gtaoA = null; }
            if (_gtaoB != null) { _gtaoB.Release(); UnityEngine.Object.DestroyImmediate(_gtaoB); _gtaoB = null; }
            if (_historyA != null) { _historyA.Release(); UnityEngine.Object.DestroyImmediate(_historyA); _historyA = null; }
            if (_historyB != null) { _historyB.Release(); UnityEngine.Object.DestroyImmediate(_historyB); _historyB = null; }
            for (int i = 0; i < _bloomDown.Length; i++) if (_bloomDown[i] != null) { _bloomDown[i].Release(); UnityEngine.Object.DestroyImmediate(_bloomDown[i]); }
            for (int i = 0; i < _bloomUp.Length; i++) if (_bloomUp[i] != null) { _bloomUp[i].Release(); UnityEngine.Object.DestroyImmediate(_bloomUp[i]); }
            _bloomDown = Array.Empty<RenderTexture>();
            _bloomUp = Array.Empty<RenderTexture>();
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            ReleaseTargets();
            if (_material != null) { UnityEngine.Object.DestroyImmediate(_material); _material = null; }
        }
    }
