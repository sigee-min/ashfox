        private void PushSubShaderGlobals()
        {
            var openings = new Vector4[32]; var zonesXZ = new Vector4[16]; var zonesY = new Vector4[16];
            int oc = 0, zc = 0;
            if (Manifest.caves != null) foreach (var cave in Manifest.caves)
            {
                if (cave.openings != null) foreach (var op in cave.openings)
                {
                    if (oc < 32 && op?.position != null && op.position.Length >= 3)
                        openings[oc++] = new Vector4(AshfoxGltfSpace.ToUnityX(op.position[0]), op.position[1], op.position[2], op.radius);
                }
                if (zc < 16 && cave.entrance != null && cave.entrance.Length >= 3)
                {
                    float ex0 = AshfoxGltfSpace.ToUnityX(cave.entrance[0]), ez0 = cave.entrance[2], ey0 = cave.entrance[1];
                    float ex1 = (cave.exit != null && cave.exit.Length >= 3) ? AshfoxGltfSpace.ToUnityX(cave.exit[0]) : ex0;
                    float ez1 = (cave.exit != null && cave.exit.Length >= 3) ? cave.exit[2] : ez0;
                    float ey1 = (cave.exit != null && cave.exit.Length >= 3) ? cave.exit[1] : ey0;
                    float pad = Mathf.Max(cave.radius + 14f, 18f);
                    float minX = Mathf.Min(ex0, ex1) - pad, maxX = Mathf.Max(ex0, ex1) + pad;
                    float minZ = Mathf.Min(ez0, ez1) - pad, maxZ = Mathf.Max(ez0, ez1) + pad;
                    float minY = Mathf.Min(ey0, ey1) - pad, maxY = Mathf.Max(ey0, ey1) + pad * 0.6f;
                    if (cave.chambers != null) foreach (var ch in cave.chambers) if (ch?.at != null && ch.at.Length >= 3)
                    {
                        float cx = AshfoxGltfSpace.ToUnityX(ch.at[0]), cy = ch.at[1], cz = ch.at[2];
                        float rx = (ch.size != null && ch.size.Length >= 3) ? ch.size[0] + 4f : pad;
                        float hh = (ch.size != null && ch.size.Length >= 3) ? ch.size[1] + 4f : pad;
                        float rz = (ch.size != null && ch.size.Length >= 3) ? ch.size[2] + 4f : pad;
                        minX = Mathf.Min(minX, cx - rx); maxX = Mathf.Max(maxX, cx + rx);
                        minZ = Mathf.Min(minZ, cz - rz); maxZ = Mathf.Max(maxZ, cz + rz);
                        minY = Mathf.Min(minY, cy - 4f); maxY = Mathf.Max(maxY, cy + hh);
                    }
                    zonesXZ[zc] = new Vector4(minX, minZ, maxX, maxZ);
                    zonesY[zc] = new Vector4(minY, maxY, 0f, 0f);
                    zc++;
                }
            }
            PushSubterraneanGlobals(oc, openings, zc, zonesXZ, zonesY);
        }
        private AshfoxSubChunkData ValidateAndDecodeChunkSub(int cx, int cz, AshfoxWorldChunkMeta meta, byte[] subBin)
        {
            string declared = meta?.subBinPath;
            byte[] raw = subBin;
            if (!string.IsNullOrEmpty(declared) && (raw == null || raw.Length == 0))
            {
                if (!IsSafeRelPath(declared)) throw new InvalidDataException("Unsafe subBinPath: " + declared);
                if (!string.IsNullOrEmpty(BaseDir))
                {
                    string full = Path.Combine(BaseDir, declared);
                    if (File.Exists(full)) raw = File.ReadAllBytes(full);
                }
            }
            if (string.IsNullOrEmpty(declared) && raw == null) return null;
            var decoded = DecodeSubSpans(raw);
            if (decoded == null)
                throw new InvalidDataException("Invalid or missing ASUB sidecar for chunk (" + cx + ", " + cz + ")");
            return decoded;
        }
        public void RegisterChunk(int cx, int cz, GameObject chunkGo, byte[] navBin = null, byte[] heightBin = null, byte[] subBin = null, byte[] glb = null, byte[] giBin = null)
        {
            if (_disposed) { if (chunkGo != null) UnityEngine.Object.Destroy(chunkGo); return; }
            var meta = FindChunkMeta(cx, cz);
            AshfoxSubChunkData subData = null;
            byte[] giBytes;
            Ashfox.Sdk.VoxelGi.VoxelGiBrick[] giBricks;
            try
            {
                (giBytes, giBricks) = ValidateAndDecodeChunkGi(cx, cz, meta, giBin);
                subData = ValidateAndDecodeChunkSub(cx, cz, meta, subBin);
            }
            catch { if (chunkGo != null) UnityEngine.Object.Destroy(chunkGo); throw; }
            UnloadChunk(cx, cz);
            TerrainData td = null;
            GameObject colliderHost = null;
            var waterOut = new List<Renderer>();
            var floraOut = new List<Renderer>();
            List<(Renderer r, AshfoxNodeMeta meta, Transform scatterOwner, AshfoxWorldBatch.ScopeFlags flags)> scanned = null;
            if (chunkGo != null)
            {
                if (glb != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(chunkGo, glb);
                chunkGo.transform.SetParent(Root.transform, false);
                scanned = IndexScope(chunkGo, waterOut, floraOut, meta?.lodDistances);
                float colliderRadius = AshfoxWorldBatch.ColliderAttachRadiusM;
                if (!_hasColliderFocus)
                {
                    var mainCam = Camera.main;
                    if (mainCam != null) { _colliderFocus = mainCam.transform.position; _hasColliderFocus = true; }
                }
                if (!_hasColliderFocus || AshfoxWorldBatch.ChunkDistanceSq(meta, cx, cz, Manifest.size, Manifest.chunkSize, AshfoxGltfSpace.ToGltfX(_colliderFocus.x), _colliderFocus.z) <= colliderRadius * colliderRadius)
                    td = AttachChunkColliders(cx, cz, chunkGo, heightBin, out colliderHost);
            }
            var record = new AshfoxChunkRecord { cx = cx, cz = cz, go = chunkGo, nav = navBin, height = heightBin, gi = giBytes, td = td, colliderHost = colliderHost, sub = subData, water = waterOut, flora = floraOut };
            _chunks[(cx, cz)] = record;
            PublishChunkGiBricks(cx, cz, giBricks);
            _shelterGrids.Remove((cx, cz));
            _weatherRevision++;
            if (scanned != null) record.scatter = BindStreamedScatter(scanned);
            if (waterOut.Count > 0) RebuildShoreMapTexture();
            if (!_subShaderPushed) { _subShaderPushed = true; PushSubShaderGlobals(); }
        }

        private List<AshfoxScatterDrawBatch> BindStreamedScatter(List<(Renderer r, AshfoxNodeMeta meta, Transform scatterOwner, AshfoxWorldBatch.ScopeFlags flags)> scanned)
        {
            var groups = new Dictionary<(Transform,Mesh,Material,int), AshfoxScatterDrawBatch>();
            for (int ri = 0; ri < scanned.Count; ri++)
            {
                var entry = scanned[ri];
                if (entry.scatterOwner == null || !(entry.r is MeshRenderer renderer) || !renderer.enabled) continue;
                var filter = renderer.GetComponent<MeshFilter>();
                if (filter == null || filter.sharedMesh == null) continue;
                var pos = Root.transform.TransformPoint(Root.transform.InverseTransformPoint(renderer.transform.position) + Vector3.up * AshfoxSdkTuning.ScatterWetProbeY);
                float exposure = QueryWetExposureAt(pos);
                var mats = renderer.sharedMaterials;
                for (int i = 0; i < mats.Length && i < filter.sharedMesh.subMeshCount; i++)
                {
                    var mat = mats[i];
                    if (mat == null) continue;
                    var key = (entry.scatterOwner, filter.sharedMesh, mat, i);
                    if (!groups.TryGetValue(key, out var batch))
                    {
                        batch = new AshfoxScatterDrawBatch(entry.scatterOwner, renderer, filter.sharedMesh, mat, i);
                        groups[key] = batch;
                    }
                    batch.Add(renderer.transform, exposure);
                }
                // Submit one instanced draw per exported group, not Renderer property blocks.
                renderer.enabled = false;
            }
            return groups.Count > 0 ? new List<AshfoxScatterDrawBatch>(groups.Values) : null;
        }

        private sealed class TerrainVariantSet
        {
            internal Material near;
            internal Material mid;
            internal Material far;
        }
        private sealed class TerrainSurfaceEntry
        {
            internal Renderer renderer;
            internal int slot;
            internal TerrainVariantSet variants;
            internal Material[] slotBuffer;
            internal int[] referencedLayers;
            internal int[] borderLayers;
            internal float[] localDepths;
            internal float maxRelief;
            internal bool reliefValid;
        }
        private readonly Dictionary<string, TerrainVariantSet> _terrainVariantSets = new Dictionary<string, TerrainVariantSet>();
        private readonly List<TerrainSurfaceEntry> _terrainSurfaces = new List<TerrainSurfaceEntry>();
        private readonly List<Vector2> _uv2Scratch = new List<Vector2>();
        private float[] _terrainDepthsBuf;
        private Camera _lastTerrainCam;

        private static void SetVariantKeywords(Material mat, bool depthWrite, bool mid)
        {
            if (depthWrite) mat.EnableKeyword(Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthWriteKeyword);
            else mat.DisableKeyword(Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthWriteKeyword);
            if (mid) mat.EnableKeyword(Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomMidKeyword);
            else mat.DisableKeyword(Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomMidKeyword);
        }

        private TerrainVariantSet GetOrCreateTerrainVariants(string key, Material src, bool hasSkyExp, SurfaceAtlas atlas)
        {
            if (_terrainVariantSets.TryGetValue(key, out var existing) && existing.near != null && existing.mid != null && existing.far != null)
                return existing;
            Material near;
            if (src.HasProperty("_BaseArr"))
            {
                near = _ownedChunkMaterials.Track(new Material(src) { name = src.name + "_pom_near", enableInstancing = true });
            }
            else
            {
                near = _ownedChunkMaterials.Track(new Material(Shader.Find("Ashfox/WorldTerrainArray")) { name = src.name + "_pom_near", enableInstancing = true });
                near.SetFloat("_AshfoxHasSkyExposure", hasSkyExp ? 1f : 0f);
                if (src.HasProperty("_OcclusionMap")) near.SetTexture("_AoLut", src.GetTexture("_OcclusionMap"));
            }
            var mid = _ownedChunkMaterials.Track(new Material(near) { name = src.name + "_pom_mid", enableInstancing = true });
            var far = _ownedChunkMaterials.Track(new Material(near) { name = src.name + "_pom_far", enableInstancing = true });
            SetVariantKeywords(near, true, false);
            SetVariantKeywords(mid, false, true);
            SetVariantKeywords(far, false, false);
            var set = new TerrainVariantSet { near = near, mid = mid, far = far };
            var activeAtlas = atlas ?? _terrainAtlas;
            foreach (var v in new[] { near, mid, far })
            {
                if (ReceivesPoints(v)) TrackReceiver(v);
                if (_terrainArrayMatSet.Add(v))
                {
                    BindSurface(v, activeAtlas);
                    if (_sharedBaseArr != null)
                        ApplyTerrainArraysToMaterial(v, _sharedBaseArr, _sharedOrmhArr, _sharedNormArr, AshfoxSdkTuning.PomHeightScale, AshfoxSdkTuning.PomFadeEndM);
                }
            }
            _terrainVariantSets[key] = set;
            return set;
        }

        private static int[] ExtractReferencedLayers(Mesh mesh, List<Vector2> scratch)
        {
            if (mesh == null || !mesh.isReadable) return null;
            scratch.Clear();
            mesh.GetUVs(1, scratch);
            if (scratch.Count == 0) return null;
            var seen = new bool[256];
            int count = 0;
            for (int i = 0; i < scratch.Count; i++)
            {
                int idx = Mathf.Clamp(Mathf.FloorToInt(scratch[i].y * 255f + 0.5f), 0, 255);
                if (!seen[idx]) { seen[idx] = true; count++; }
            }
            var refs = new int[count];
            int pos = 0;
            for (int i = 0; i < 256; i++) if (seen[i]) refs[pos++] = i;
            return refs;
        }

        private float ComputeEntryRelief(TerrainSurfaceEntry entry)
        {
            var depths = (_terrainDepthsBuf != null && _terrainDepthsBuf.Length > 0) ? _terrainDepthsBuf : entry.localDepths;
            if (depths == null || depths.Length == 0) return 0f;
            if (entry.referencedLayers != null && entry.referencedLayers.Length > 0)
                return Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.ComputeTileMaxReliefDepth(depths, entry.referencedLayers, entry.borderLayers);
            float maxD = 0f;
            for (int i = 0; i < depths.Length; i++) if (depths[i] > maxD) maxD = depths[i];
            return maxD;
        }

        internal void RecomputeTerrainReliefDepths()
        {
            if (_disposed) return;
            int count = TerrainReliefDepthsM.Count;
            if (_terrainDepthsBuf == null || _terrainDepthsBuf.Length != count) _terrainDepthsBuf = new float[count];
            for (int i = 0; i < count; i++) _terrainDepthsBuf[i] = TerrainReliefDepthsM[i];
            for (int i = _terrainSurfaces.Count - 1; i >= 0; i--)
            {
                var entry = _terrainSurfaces[i];
                if (entry.renderer == null) { _terrainSurfaces.RemoveAt(i); continue; }
                entry.maxRelief = ComputeEntryRelief(entry);
                entry.reliefValid = true;
            }
        }

        internal void UpdateTerrainVariants(Camera camera)
        {
            if (_disposed || camera == null) return;
            _lastTerrainCam = camera;
            bool pomEnabled = _tier.pomSteps > 0;
            for (int i = _terrainSurfaces.Count - 1; i >= 0; i--)
            {
                var entry = _terrainSurfaces[i];
                if (entry.renderer == null || entry.variants.far == null) { _terrainSurfaces.RemoveAt(i); continue; }
                if (!entry.reliefValid)
                {
                    entry.maxRelief = ComputeEntryRelief(entry);
                    entry.reliefValid = true;
                }
                Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.SelectTerrainVariant(
                    entry.renderer,
                    entry.slot,
                    entry.slotBuffer,
                    entry.variants.near,
                    entry.variants.mid,
                    entry.variants.far,
                    camera,
                    entry.maxRelief,
                    Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthSwitchStartM,
                    Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthSwitchEndM,
                    pomEnabled);
            }
        }

        internal void RenderScatter(Camera camera)
        {
            if (_disposed || camera == null || !Root.activeInHierarchy) return;
            UpdateTerrainVariants(camera);
            RenderAmbient(camera);
            var wetness = GetWetness();
            foreach (var chunk in _chunks.Values)
                if (chunk.scatter != null) foreach (var batch in chunk.scatter) batch.Render(camera, wetness, _wetRippleTime, _waterHorizonColor, _waterSkyColor);
        }

        public void UpdateColliderRing(Vector3 focus)
        {
            if (_disposed) return;
            _colliderFocus = focus;
            _hasColliderFocus = true;
            float colliderRadius = AshfoxWorldBatch.ColliderAttachRadiusM;
            float attachSq = colliderRadius * colliderRadius;
            float detachSq = AshfoxWorldBatch.ColliderDetachRadiusM * AshfoxWorldBatch.ColliderDetachRadiusM;
            float floraCullSq = AshfoxWorldBatch.FloraCullDistanceM * AshfoxWorldBatch.FloraCullDistanceM;
            float gx = AshfoxGltfSpace.ToGltfX(focus.x);
            _chunkKeyScratch.Clear();
            foreach (var key in _chunks.Keys) _chunkKeyScratch.Add(key);
            for (int i = 0; i < _chunkKeyScratch.Count; i++)
            {
                var key = _chunkKeyScratch[i];
                var entry = _chunks[key];
                if (entry == null || entry.go == null) continue;
                float distSq = AshfoxWorldBatch.ChunkDistanceSq(FindChunkMeta(entry.cx, entry.cz), entry.cx, entry.cz, Manifest.size, Manifest.chunkSize, gx, focus.z);
                if (entry.colliderHost == null && distSq <= attachSq)
                {
                    entry.td = AttachChunkColliders(entry.cx, entry.cz, entry.go, entry.height, out var host);
                    entry.colliderHost = host;
                }
                else if (entry.colliderHost != null && distSq > detachSq)
                {
                    UnityEngine.Object.Destroy(entry.colliderHost);
                    if (entry.td != null) UnityEngine.Object.Destroy(entry.td);
                    entry.colliderHost = null;
                    entry.td = null;
                }
                bool showFlora = distSq <= floraCullSq;
                if (entry.flora != null)
                {
                    for (int fi = 0; fi < entry.flora.Count; fi++)
                    {
                        var fr = entry.flora[fi];
                        if (fr != null && AshfoxWorldBatch.IsGroundFloraRenderer(fr) && fr.enabled != showFlora)
                            fr.enabled = showFlora;
                    }
                }
            }
            UpdateInteriorPropCulling(focus);
        }
        public void UpdateInteriorPropCulling(Vector3 focus)
        {
            float cullSq = AshfoxInteriorCullDistM * AshfoxInteriorCullDistM;
            for (int i = _interiorPropNodes.Count - 1; i >= 0; i--)
            {
                var item = _interiorPropNodes[i];
                if (item.tr == null) { _interiorPropNodes.RemoveAt(i); continue; }
                bool inside = (item.pos - focus).sqrMagnitude <= cullSq;
                if (item.tr.gameObject.activeSelf != inside) item.tr.gameObject.SetActive(inside);
            }
        }
        private static string CanonicalMaterialKey(AshfoxNodeMeta meta, AshfoxWorldBatch.ScopeFlags flags, Material mat)
        {
            string baseName = AshfoxWorldBatch.NormalizeMaterialName(mat.name);
            bool lod12 = (flags & (AshfoxWorldBatch.ScopeFlags.Lod1 | AshfoxWorldBatch.ScopeFlags.Lod2)) != 0;
            bool hasSkyExp = meta != null && meta.ashfoxHasSkyExposure;
            return (meta?.hasLightBake == true ? "baked|" : "") + (lod12 ? baseName + "|lod12" : baseName + "|lod0") + (hasSkyExp ? "|skyexp:1" : "|skyexp:0");
        }
        private static bool IsGltfFloraMaterial(Material src)
        {
            return src.HasProperty("baseColorTexture") || src.HasProperty("normalTexture") || src.HasProperty("metallicRoughnessTexture") || src.HasProperty("occlusionTexture");
        }
        private static string FloraTexKey(Material src, string prop)
        {
            if (!src.HasProperty(prop)) return "0";
            var tex = src.GetTexture(prop);
            var s = src.GetTextureScale(prop);
            var o = src.GetTextureOffset(prop);
            return (tex != null ? tex.GetInstanceID().ToString() : "0") + "@" + s.x.ToString("F3") + "," + s.y.ToString("F3") + "," + o.x.ToString("F3") + "," + o.y.ToString("F3");
        }
        private static string FloraPbrKey(Material src)
        {
            bool gltf = IsGltfFloraMaterial(src);
            string alb = src.HasProperty("baseColorTexture") ? "baseColorTexture" : src.HasProperty("_BaseMap") ? "_BaseMap" : "_MainTex";
            string norm = gltf && src.HasProperty("normalTexture") ? "normalTexture" : "_BumpMap";
            string mr = gltf && src.HasProperty("metallicRoughnessTexture") ? "metallicRoughnessTexture" : "_MetallicGlossMap";
            string ao = gltf && src.HasProperty("occlusionTexture") ? "occlusionTexture" : "_OcclusionMap";
            float bump = gltf && src.HasProperty("normalTexture_scale") ? src.GetFloat("normalTexture_scale") : (src.HasProperty("_BumpScale") ? src.GetFloat("_BumpScale") : 0.75f);
            float rough = gltf && src.HasProperty("roughnessFactor") ? src.GetFloat("roughnessFactor") : 1f;
            float metal = gltf && src.HasProperty("metallicFactor") ? src.GetFloat("metallicFactor") : (src.HasProperty("_Metallic") ? src.GetFloat("_Metallic") : 0f);
            float gloss = src.HasProperty("_Glossiness") ? src.GetFloat("_Glossiness") : (src.HasProperty("_Smoothness") ? src.GetFloat("_Smoothness") : 0f);
            float occ = gltf && src.HasProperty("occlusionTexture_strength") ? src.GetFloat("occlusionTexture_strength") : (src.HasProperty("_OcclusionStrength") ? src.GetFloat("_OcclusionStrength") : 1f);
            return "|pbr:" + (gltf ? "g" : "u") + ":" + FloraTexKey(src, alb) + ":" + FloraTexKey(src, norm) + ":" + FloraTexKey(src, mr) + ":" + FloraTexKey(src, ao) + ":" + bump.ToString("F3") + ":" + rough.ToString("F3") + ":" + metal.ToString("F3") + ":" + gloss.ToString("F3") + ":" + occ.ToString("F3");
        }
        private static bool CopyFloraTex(Material src, Material dst, string from, string to)
        {
            if (!src.HasProperty(from)) { dst.SetTexture(to, null); return false; }
            var tex = src.GetTexture(from);
            dst.SetTexture(to, tex);
            dst.SetTextureScale(to, src.GetTextureScale(from));
            dst.SetTextureOffset(to, src.GetTextureOffset(from));
            return tex != null;
        }
        private static void BindGroundFloraPbr(Material src, Material dst)
        {
            bool gltf = IsGltfFloraMaterial(src);
            dst.SetFloat("_GltfOrmPacked", gltf ? 1f : 0f);
            bool hasNorm = CopyFloraTex(src, dst, gltf && src.HasProperty("normalTexture") ? "normalTexture" : "_BumpMap", "_BumpMap");
            dst.SetFloat("_HasNormalMap", hasNorm ? 1f : 0f);
            dst.SetFloat("_BumpScale", gltf && src.HasProperty("normalTexture_scale") ? src.GetFloat("normalTexture_scale") : (src.HasProperty("_BumpScale") ? src.GetFloat("_BumpScale") : 0.75f));
            bool hasMr = CopyFloraTex(src, dst, gltf && src.HasProperty("metallicRoughnessTexture") ? "metallicRoughnessTexture" : "_MetallicGlossMap", "_MetallicGlossMap");
            dst.SetFloat("_HasMetallicGlossMap", hasMr ? 1f : 0f);
            dst.SetFloat("_Roughness", gltf && src.HasProperty("roughnessFactor") ? src.GetFloat("roughnessFactor") : 1f);
            dst.SetFloat("_Metallic", gltf && src.HasProperty("metallicFactor") ? src.GetFloat("metallicFactor") : (src.HasProperty("_Metallic") ? src.GetFloat("_Metallic") : 0f));
            float gloss = src.HasProperty("_Glossiness") ? src.GetFloat("_Glossiness") : (src.HasProperty("_Smoothness") ? src.GetFloat("_Smoothness") : 0f);
            dst.SetFloat("_Glossiness", gloss);
            bool hasAo = CopyFloraTex(src, dst, gltf && src.HasProperty("occlusionTexture") ? "occlusionTexture" : "_OcclusionMap", "_OcclusionMap");
            dst.SetFloat("_HasOcclusionMap", hasAo ? 1f : 0f);
            dst.SetFloat("_OcclusionStrength", gltf && src.HasProperty("occlusionTexture_strength") ? src.GetFloat("occlusionTexture_strength") : (src.HasProperty("_OcclusionStrength") ? src.GetFloat("_OcclusionStrength") : 1f));
        }
        private static void BindWaterMaterial(ResolvedWater r, Material m)
        {
            var err = r.OpticsError();
            if (err != null) throw new FormatException(err);
            m.name = r.id + " (" + r.kind + ", " + r.preset + ")";
            foreach (var (k, v) in new (string, float[])[] { ("_Extinction", r.extinctionPerMeter), ("_ShoreExtinction", r.shoreExtinctionPerMeter), ("_ScatterAlbedo", r.scatterAlbedo) })
                if (m.HasProperty(k)) m.SetVector(k, new Vector4(v[0], v[1], v[2], 0));
            foreach (var (k, v) in new (string, float)[] {
                ("_FresnelF0", r.fresnelF0), ("_FresnelMax", r.fresnelMax), ("_MinAlpha", r.minSurfaceAlpha),
                ("_Roughness", r.ggxRoughness), ("_ToksvigDistance", r.toksvigDistMeters), ("_ToksvigGain", r.toksvigRoughnessGain),
                ("_Refraction", r.refractionStrength), ("_CausticsStrength", r.causticStrength),
                ("_FoamStyle", ResolvedWater.FoamStyleIndex(r.foamStyle)), ("_FoamStrength", r.foamStrength),
                ("_FoamBand", r.foamBandWidthM), ("_FoamPersistence", r.foamPersistenceS),
                ("_WaveHeight", r.waveScale), ("_Choppiness", r.choppiness), ("_FlowSpeed", r.flowSpeedScale),
                ("_Clarity", r.clarity), ("_GodRayStrength", r.godRayStrength), ("_UnderwaterClarity", r.underwaterClarity)
            }) if (m.HasProperty(k)) m.SetFloat(k, v);
            // Native URP/Standard water materials without _Roughness expose inverted _Smoothness/_Glossiness.
            if (!m.HasProperty("_Roughness"))
            {
                float smoothness = AshfoxWetBinding.RoughnessToSmoothness(r.ggxRoughness);
                if (m.HasProperty("_Smoothness")) m.SetFloat("_Smoothness", smoothness);
                if (m.HasProperty("_Glossiness")) m.SetFloat("_Glossiness", smoothness);
            }
        }
        private Material ResolveWaterMaterialForRenderer(bool hasSkyExp, Material imported, int body, ResolvedWater record)
        {
            var src = _waterMaterial != null ? _waterMaterial : imported;
            if (record == null) return src;
            var ripple = imported != null && imported.HasProperty("_BumpMap") ? imported.GetTexture("_BumpMap") : null;
            bool custom = _waterMaterial != null;
            string key = "water:" + body + "|" + hasSkyExp + "|" + ripple?.GetInstanceID() + "|" + _waterMaterial?.GetInstanceID();
            if (!_sharedChunkMaterials.TryGetValue(key, out var variant) || variant == null)
            {
                var water = custom ? new Material(src) : new Material(Shader.Find("Ashfox/WorldWater"));
                try
                {
                    water.enableInstancing = true;
                    if (!custom && ripple != null) water.SetTexture("_RippleMap", ripple);
                    water.SetFloat("_HasRippleMap", water.GetTexture("_RippleMap") != null ? 1f : 0f);
                    water.SetFloat("_AshfoxHasSkyExposure", hasSkyExp ? 1f : 0f);
                    BindWaterMaterial(record, water);
                }
                catch { UnityEngine.Object.Destroy(water); throw; }
                variant = _ownedChunkMaterials.Track(water);
                _sharedChunkMaterials[key] = variant;
            }
            return variant;
        }
        private (AshfoxNodeMeta meta, int?[] bodyIndices, ResolvedWater[] resolved) ResolveRendererWaterSlots(Renderer r, AshfoxNodeMeta meta = null)
        {
            meta = meta != null ? meta : r.GetComponent<AshfoxNodeMeta>();
            var mats = r.sharedMaterials ?? Array.Empty<Material>();
            var records = Manifest.water;
            if (records == null || records.Length == 0 || meta == null)
                return (meta, null, null);
            string owner = string.IsNullOrEmpty(r.name) ? "water renderer" : r.name;
            return (meta, meta.waterBodies, ResolvedWater.ResolveSlotBodies(records, meta.waterBodies, mats.Length, owner));
        }
        private void ApplyResolvedWaterMaterials(Renderer r, AshfoxNodeMeta meta, int?[] bodyIndices, ResolvedWater[] resolved)
        {
            var mats = r.sharedMaterials;
            if (mats == null) return;
            bool hasSkyExp = meta != null && meta.ashfoxHasSkyExposure;
            var next = new Material[mats.Length];
            for (int i = 0; i < mats.Length; i++)
                next[i] = resolved != null
                    ? ResolveWaterMaterialForRenderer(hasSkyExp, mats[i], bodyIndices[i].Value, resolved[i])
                    : (_waterMaterial != null ? _waterMaterial : mats[i]);
            r.sharedMaterials = next;
            for (int i = 0; i < next.Length; i++)
                if (next[i] != null && _waterMatSet.Add(next[i])) { _waterMaterials.Add(next[i]); ApplyWaterAtmosphere(next[i]); }
        }
        private void BindWaterRendererMaterials(Renderer r, AshfoxNodeMeta meta = null)
        {
            if (r == null) return;
            var (resolvedMeta, bodyIndices, resolved) = ResolveRendererWaterSlots(r, meta);
            ApplyResolvedWaterMaterials(r, resolvedMeta, bodyIndices, resolved);
        }
        // @ashfox:water-grid
        private List<(Renderer r, AshfoxNodeMeta meta, Transform scatterOwner, AshfoxWorldBatch.ScopeFlags flags)> IndexScope(GameObject scope, List<Renderer> waterOut, List<Renderer> floraOut, float[] lodDistances = null)
        {
            if (scope == null) return null;
            var scanned = new List<(Renderer r, AshfoxNodeMeta meta, Transform scatterOwner, AshfoxWorldBatch.ScopeFlags flags)>();
            var lodGroups = new Dictionary<Transform, Transform[]>();
            AshfoxWorldBatch.ScanScope(scope, scanned, _interiorPropNodes, lodGroups);
            var foliageSh = Shader.Find("Ashfox/WorldFoliageMask");
            var leafSh = Shader.Find("Ashfox/WorldLeafBlock");
            for (int ri = 0; ri < scanned.Count; ri++)
            {
                var (r, meta, _, flags) = scanned[ri];
                if (r == null) continue;
                string role = meta != null && !string.IsNullOrEmpty(meta.ashfoxRole) ? meta.ashfoxRole : "";
                TrackCaster(r, false);
                if (role != "terrain" && meta?.hasLightBake == true) BindBakedSlots(r);
                bool isWater = meta?.waterBodies != null || (flags & AshfoxWorldBatch.ScopeFlags.Water) != 0 || (r.sharedMaterial != null && AshfoxWorldBatch.IsWaterMaterialName(r.sharedMaterial.name));
                if (isWater)
                {
                    BindWaterRendererMaterials(r, meta);
                    r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    if (r.sharedMaterial != null && _waterMatSet.Add(r.sharedMaterial)) { _waterMaterials.Add(r.sharedMaterial); ApplyWaterAtmosphere(r.sharedMaterial); }
                    waterOut?.Add(r);
                    _waterRenderers.Add(r);
                    StampWaterMeshToGrid(r);
                    continue;
                }
                var mats = r.sharedMaterials;
                bool matsChanged = false;
                bool hasSkyExp = meta != null && meta.ashfoxHasSkyExposure;
                List<(int slot, TerrainVariantSet variants, SurfaceAtlas atlas)> terrainSlots = null;
                for (int i = 0; i < mats.Length; i++)
                {
                    var m = mats[i];
                    if (m == null) continue;
                    string mName = AshfoxWorldBatch.NormalizeMaterialName(m.name);
                    if (role == "flora_ground" || mName == "world_flora_mask") continue;
                    string key = CanonicalMaterialKey(meta, flags, m);
                    var atlases = meta?.surfaces;
                    var slotAtlas = atlases != null && i < atlases.Length ? atlases[i] : null;
                    if (_sharedChunkMaterials.TryGetValue(key, out var canonical) && canonical != null)
                    {
                        if (!canonical.enableInstancing) canonical.enableInstancing = true;
                        if (m != canonical) { mats[i] = canonical; matsChanged = true; }
                        if (_terrainVariantSets.TryGetValue(key, out var cachedVariants) && cachedVariants.far != null)
                        {
                            if (terrainSlots == null) terrainSlots = new List<(int, TerrainVariantSet, SurfaceAtlas)>();
                            terrainSlots.Add((i, cachedVariants, slotAtlas));
                        }
                    }
                    else
                    {
                        Material target;
                        if (role == "terrain" || m.HasProperty("_BaseArr"))
                        {
                            var variants = GetOrCreateTerrainVariants(key, m, hasSkyExp, slotAtlas);
                            target = variants.far;
                            if (terrainSlots == null) terrainSlots = new List<(int, TerrainVariantSet, SurfaceAtlas)>();
                            terrainSlots.Add((i, variants, slotAtlas));
                        }
                        else
                        {
                            target = AshfoxWetBinding.BindChunkMaterial(m, hasSkyExp, m.HasProperty("_AshfoxHasSkyExposure"),
                                () => {
                                    var variant = new Material(m) { name = m.name + "_skyexp", enableInstancing = true };
                                    variant.SetFloat("_AshfoxHasSkyExposure", 1f);
                                    return variant;
                                }, _ownedChunkMaterials);
                            if (ReceivesPoints(target))
                            {
                                if (target == m && !_ownedChunkMaterials.Contains(m))
                                    target = _ownedChunkMaterials.Track(new Material(m) { name = m.name, enableInstancing = true });
                                TrackReceiver(target);
                            }
                        }
                        if (target != m) { mats[i] = target; matsChanged = true; }
                        else if (!target.enableInstancing) target.enableInstancing = true;
                        _sharedChunkMaterials[key] = target;
                    }
                }
                if (matsChanged) r.sharedMaterials = mats;
                if (terrainSlots != null && terrainSlots.Count > 0)
                {
                    var mf = r.GetComponent<MeshFilter>();
                    var refs = ExtractReferencedLayers(mf != null ? mf.sharedMesh : null, _uv2Scratch);
                    var mountCam = _lastTerrainCam != null ? _lastTerrainCam : Camera.main;
                    bool pomEnabled = _tier.pomSteps > 0;
                    for (int ti = 0; ti < terrainSlots.Count; ti++)
                    {
                        var ts = terrainSlots[ti];
                        int[] borders = null;
                        if (ts.atlas?.layers != null)
                        {
                            borders = new int[ts.atlas.layers.Length];
                            for (int bi = 0; bi < borders.Length; bi++) borders[bi] = ts.atlas.layers[bi].borderLayer;
                        }
                        var entry = new TerrainSurfaceEntry
                        {
                            renderer = r,
                            slot = ts.slot,
                            variants = ts.variants,
                            slotBuffer = mats,
                            referencedLayers = refs,
                            borderLayers = borders,
                            localDepths = ts.atlas?.pomDepthM,
                        };
                        entry.maxRelief = ComputeEntryRelief(entry);
                        entry.reliefValid = (_terrainDepthsBuf != null && _terrainDepthsBuf.Length > 0) || (entry.localDepths != null && entry.localDepths.Length > 0);
                        _terrainSurfaces.Add(entry);
                        if (mountCam != null)
                            Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.SelectTerrainVariant(
                                r, ts.slot, mats, ts.variants.near, ts.variants.mid, ts.variants.far, mountCam, entry.maxRelief,
                                Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthSwitchStartM,
                                Ashfox.Sdk.DepthSurface.AshfoxDepthSurface.PomDepthSwitchEndM,
                                pomEnabled);
                    }
                }
                bool underInterior = (flags & AshfoxWorldBatch.ScopeFlags.InteriorProps) != 0;
                bool horizonOrLod2 = (flags & (AshfoxWorldBatch.ScopeFlags.HorizonOrNoShadow | AshfoxWorldBatch.ScopeFlags.Lod2)) != 0;
                if (underInterior || horizonOrLod2) r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                if (underInterior) r.gameObject.layer = AshfoxInteriorPropLayer;
                string matName = r.sharedMaterial != null ? AshfoxWorldBatch.NormalizeMaterialName(r.sharedMaterial.name) : "";
                bool isGround = role == "flora_ground" || matName == "world_flora_mask";
                if (_sharedBaseArr != null) ApplyTerrainArraysToRenderer(r, _sharedBaseArr, _sharedOrmhArr, _sharedNormArr, AshfoxSdkTuning.PomHeightScale, AshfoxSdkTuning.PomFadeEndM);
                bool isFlora = (flags & (AshfoxWorldBatch.ScopeFlags.FloraGround | AshfoxWorldBatch.ScopeFlags.LeafBlock)) != 0 || (r.sharedMaterial != null && AshfoxWorldBatch.IsFloraMaterialName(r.sharedMaterial.name));
                if (!isFlora) continue;
                bool isLeafBlock = role == "leaf_block" || matName == "world_leaf_block";
                bool isScatter = matName == "world_scatter";
                if (!underInterior && !horizonOrLod2)
                    r.shadowCastingMode = isGround ? UnityEngine.Rendering.ShadowCastingMode.Off : UnityEngine.Rendering.ShadowCastingMode.On;
                r.receiveShadows = true;
                var targetSh = (isLeafBlock || isScatter) ? leafSh : foliageSh;
                if (targetSh != null && r.sharedMaterial != null && (r.sharedMaterial.shader != targetSh || isScatter))
                {
                    var src = r.sharedMaterial;
                    string floraKey = CanonicalMaterialKey(meta, flags, src) + "|flora_sh" + (isGround ? FloraPbrKey(src) : "");
                    if (!_sharedChunkMaterials.TryGetValue(floraKey, out var dst) || dst == null)
                    {
                        dst = src.shader == targetSh ? new Material(src) : new Material(targetSh);
                        dst.name = src.name; dst.enableInstancing = true;
                        string albedo = src.HasProperty("baseColorTexture") ? "baseColorTexture" : src.HasProperty("_BaseMap") ? "_BaseMap" : "_MainTex";
                        if (src.HasProperty(albedo))
                        {
                            dst.SetTexture("_MainTex", src.GetTexture(albedo));
                            dst.SetTextureScale("_MainTex", src.GetTextureScale(albedo));
                            dst.SetTextureOffset("_MainTex", src.GetTextureOffset(albedo));
                        }
                        string tint = src.HasProperty("baseColorFactor") ? "baseColorFactor" : src.HasProperty("_BaseColor") ? "_BaseColor" : "_Color";
                        if (src.HasProperty(tint)) dst.SetColor("_Color", src.GetColor(tint));
                        if (isGround) BindGroundFloraPbr(src, dst);
                        if (isLeafBlock || isScatter)
                        {
                            void CopyTex(string k) { if (src.HasProperty(k)) dst.SetTexture(k, src.GetTexture(k)); }
                            void CopyFlt(string k) { if (src.HasProperty(k)) dst.SetFloat(k, src.GetFloat(k)); }
                            CopyTex("_BumpMap"); CopyFlt("_BumpScale"); CopyTex("_MetallicGlossMap"); CopyFlt("_Metallic");
                            if (src.HasProperty("_Glossiness")) dst.SetFloat("_Glossiness", src.GetFloat("_Glossiness"));
                            else if (src.HasProperty("_Smoothness")) dst.SetFloat("_Glossiness", src.GetFloat("_Smoothness"));
                            if (isScatter) { dst.SetFloat("_IsOpaque", 1f); dst.renderQueue = (int)UnityEngine.Rendering.RenderQueue.Geometry; dst.SetOverrideTag("RenderType", "Opaque"); _scatterMaterials.Add(dst); ApplyScatterReflection(dst); }
                            else { dst.SetFloat("_IsOpaque", 0f); dst.SetFloat("_Cull", 0f); }
                        }
                        if (!isScatter) dst.SetFloat("_Cutoff", 0.5f);
                        var wt = AshfoxSdkTuning.WEATHER_TUNING;
                        float baseAmp = isGround ? wt.floraGroundAmp : (isLeafBlock ? 0.032f : wt.floraCanopyAmp);
                        _floraBaseAmp[dst] = baseAmp;
                        dst.SetFloat("_FloraAmp", Mathf.Clamp(baseAmp * _windSpeed, 0f, wt.floraMaxAmp));
                        dst.SetFloat("_FloraFreq", isGround ? wt.floraGroundFreq : (isLeafBlock ? 1.05f : wt.floraCanopyFreq));
                        if (dst.HasProperty("_AshfoxHasSkyExposure")) dst.SetFloat("_AshfoxHasSkyExposure", hasSkyExp ? 1f : 0f);
                        _sharedChunkMaterials[floraKey] = dst;
                        _ownedChunkMaterials.Track(dst);
                        TrackReceiver(dst);
                    }
                    r.sharedMaterial = dst;
                }
                floraOut?.Add(r);
                _floraRenderers.Add(r);
                if (r.sharedMaterial != null && _floraMatSet.Add(r.sharedMaterial)) _floraMaterials.Add(r.sharedMaterial);
            }
            AshfoxWorldBatch.AttachLodGroupsFromMap(lodGroups, lodDistances);
            return scanned;
        }
        public void ConfigureStaticHierarchy(GameObject root, byte[] glb = null)
        {
            if (_disposed || root == null) return;
            if (glb != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(root, glb);
            IndexScope(root, null, null);
        }
        public void RegisterStructure(GameObject structureGo, string structureId = null, byte[] glb = null)
        {
            if (_disposed || structureGo == null) return;
            if (!string.IsNullOrEmpty(structureId)) AshfoxWorldBatch.ShareTemplateMeshes(structureGo, _sharedStructureMeshes, structureId);
            ConfigureStaticHierarchy(structureGo, glb);
        }
        public List<GameObject> RegisterSettlementStructures(IReadOnlyDictionary<string, GameObject> structurePrefabs, Transform parent = null)
        {
            var allPlacements = new List<AshfoxWorldPlacement>();
            if (Manifest.settlements != null)
                foreach (var s in Manifest.settlements)
                    if (s?.placements != null) allPlacements.AddRange(s.placements);
            return RegisterStructurePlacements(allPlacements, structurePrefabs, parent);
        }
        public List<GameObject> RegisterStructurePlacements(IReadOnlyList<AshfoxWorldPlacement> placements, IReadOnlyDictionary<string, GameObject> structurePrefabs, Transform parent = null)
        {
            var spawned = new List<GameObject>();
            if (_disposed || placements == null || structurePrefabs == null) return spawned;
            var host = parent != null ? parent : Root.transform;
            foreach (var p in placements)
            {
                if (p == null || string.IsNullOrEmpty(p.structure) || !structurePrefabs.TryGetValue(p.structure, out var prefab) || prefab == null) continue;
                var go = new GameObject("structure_" + (!string.IsNullOrEmpty(p.alias) ? p.alias : p.structure));
                go.transform.SetParent(host, false);
                go.transform.position = AshfoxGltfSpace.ToUnity(p.position);
                go.transform.rotation = Quaternion.Euler(0f, -p.facingDeg, 0f);
                foreach (var tr in prefab.GetComponentsInChildren<Transform>(true))
                {
                    if (tr == null || AshfoxWorldBatch.ReadAshfoxRole(tr) != "interior_props") continue;
                    var copy = UnityEngine.Object.Instantiate(tr.gameObject, go.transform, false);
                    copy.name = tr.name;
                }
                RegisterStructure(go, null);
                _settlementObjects.Add(go);
                spawned.Add(go);
            }
            if (_hasColliderFocus) UpdateInteriorPropCulling(_colliderFocus);
            return spawned;
        }
        public void RegisterHorizon(GameObject horizonGo, byte[] glb = null)
        {
            if (_disposed || horizonGo == null) return;
            if (glb != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(horizonGo, glb);
            AshfoxWorldBatch.StampNodeMeta(horizonGo.transform, "horizon");
            horizonGo.transform.SetParent(Root.transform, false);
            foreach (var r in horizonGo.GetComponentsInChildren<Renderer>(true))
            {
                if (r == null) continue;
                if (IsWaterRenderer(r))
                {
                    BindWaterRendererMaterials(r);
                    r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    _waterRenderers.Add(r);
                    continue;
                }
                r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
            }
        }
        // @ashfox:water-and-atmo
