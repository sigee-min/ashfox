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
        public void RegisterChunk(int cx, int cz, GameObject chunkGo, byte[] navBin = null, byte[] heightBin = null, byte[] subBin = null, byte[] glb = null)
        {
            if (_disposed) { if (chunkGo != null) UnityEngine.Object.Destroy(chunkGo); return; }
            UnloadChunk(cx, cz);
            TerrainData td = null;
            GameObject colliderHost = null;
            var waterOut = new List<Renderer>();
            var floraOut = new List<Renderer>();
            var meta = FindChunkMeta(cx, cz);
            if (chunkGo != null)
            {
                if (glb != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(chunkGo, glb);
                chunkGo.transform.SetParent(Root.transform, false);
                IndexAndShareScopeRenderers(chunkGo, waterOut, floraOut);
                AshfoxWorldBatch.AttachLodGroups(chunkGo, meta?.lodDistances);
                AshfoxWorldBatch.CollectInteriorProps(chunkGo, _interiorPropNodes);
                float colliderRadius = AshfoxWorldBatch.ColliderAttachRadiusM;
                if (!_hasColliderFocus)
                {
                    var mainCam = Camera.main;
                    if (mainCam != null) { _colliderFocus = mainCam.transform.position; _hasColliderFocus = true; }
                }
                if (!_hasColliderFocus || AshfoxWorldBatch.ChunkDistanceSq(meta, cx, cz, Manifest.size, Manifest.chunkSize, AshfoxGltfSpace.ToGltfX(_colliderFocus.x), _colliderFocus.z) <= colliderRadius * colliderRadius)
                    td = AttachChunkColliders(cx, cz, chunkGo, heightBin, out colliderHost);
            }
            _chunkCachedRenderers[(cx, cz)] = (waterOut, floraOut);
            _chunks[(cx, cz)] = new AshfoxChunkRecord { cx = cx, cz = cz, go = chunkGo, nav = navBin, height = heightBin, td = td, colliderHost = colliderHost, sub = DecodeSubSpans(subBin) };
            _shelterGrids.Remove((cx, cz));
            _weatherRevision++;
            if (chunkGo != null) BindStreamedScatter(cx,cz,chunkGo);
            if (waterOut.Count > 0) RebuildShoreMapTexture();
            PushSubShaderGlobals();
        }
        private readonly Dictionary<(int,int), List<AshfoxScatterDrawBatch>> _scatterBatches = new Dictionary<(int,int), List<AshfoxScatterDrawBatch>>();

        private void BindStreamedScatter(int cx, int cz, GameObject chunk)
        {
            var groups = new Dictionary<(Transform,Mesh,Material,int), AshfoxScatterDrawBatch>();
            foreach (var renderer in chunk.GetComponentsInChildren<MeshRenderer>(true))
            {
                var owner = AshfoxWorldBatch.FindInstancedScatterOwner(renderer.transform);
                if (owner == null || !renderer.enabled) continue;
                var filter = renderer.GetComponent<MeshFilter>();
                if (filter == null || filter.sharedMesh == null) continue;
                var pos = Root.transform.TransformPoint(Root.transform.InverseTransformPoint(renderer.transform.position) + Vector3.up * AshfoxSdkTuning.ScatterWetProbeY);
                float exposure = QueryWetExposureAt(pos);
                var mats = renderer.sharedMaterials;
                for (int i = 0; i < mats.Length && i < filter.sharedMesh.subMeshCount; i++)
                {
                    var mat = mats[i];
                    if (mat == null) continue;
                    var key = (owner, filter.sharedMesh, mat, i);
                    if (!groups.TryGetValue(key, out var batch))
                    {
                        batch = new AshfoxScatterDrawBatch(owner, renderer, filter.sharedMesh, mat, i);
                        groups[key] = batch;
                    }
                    batch.Add(renderer.transform, exposure);
                }
                // Submit one instanced draw per exported group, not Renderer property blocks.
                renderer.enabled = false;
            }
            _scatterBatches[(cx,cz)] = new List<AshfoxScatterDrawBatch>(groups.Values);
        }

        internal void RenderScatter(Camera camera)
        {
            if (_disposed || camera == null || !Root.activeInHierarchy) return;
            RenderAmbient(camera);
            var wetness = GetWetness();
            foreach (var batches in _scatterBatches.Values)
                foreach (var batch in batches) batch.Render(camera, wetness, _wetRippleTime, _waterHorizonColor, _waterSkyColor);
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
                if (_chunkCachedRenderers.TryGetValue(key, out var cached))
                {
                    for (int fi = 0; fi < cached.flora.Count; fi++)
                    {
                        var fr = cached.flora[fi];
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
        private static string CanonicalMaterialKey(Renderer r, Material mat)
        {
            string baseName = AshfoxWorldBatch.NormalizeMaterialName(mat.name);
            bool lod12 = AshfoxWorldBatch.IsUnderLodTier(r.transform, null, 1) || AshfoxWorldBatch.IsUnderLodTier(r.transform, null, 2);
            bool hasSkyExp = AshfoxWorldBatch.ReadAshfoxHasSkyExposure(r.transform);
            return (r.GetComponent<AshfoxNodeMeta>()?.hasLightBake == true ? "baked|" : "") + (lod12 ? baseName + "|lod12" : baseName + "|lod0") + (hasSkyExp ? "|skyexp:1" : "|skyexp:0");
        }
        private static void BindWaterMaterial(ResolvedWater resolved, Material m)
        {
            static Vector4 Rgb(float[] v) => new Vector4(v[0], v[1], v[2], 0);
            m.name = resolved.id + " (" + resolved.kind + ", " + resolved.preset + ")";
            m.SetVector("_Extinction", Rgb(resolved.extinctionPerMeter));
            m.SetVector("_ShoreExtinction", Rgb(resolved.shoreExtinctionPerMeter));
            m.SetVector("_ScatterAlbedo", Rgb(resolved.scatterAlbedo));
            m.SetFloat("_FresnelF0", resolved.fresnelF0);
            m.SetFloat("_FresnelMax", resolved.fresnelMax);
            m.SetFloat("_MinAlpha", resolved.minSurfaceAlpha);
            m.SetFloat("_Roughness", resolved.ggxRoughness);
            m.SetFloat("_ToksvigDistance", resolved.toksvigDistMeters);
            m.SetFloat("_ToksvigGain", resolved.toksvigRoughnessGain);
            m.SetFloat("_Refraction", resolved.refractionStrength);
            m.SetFloat("_CausticsStrength", resolved.causticStrength);
            m.SetFloat("_FoamStyle", ResolvedWater.FoamStyleIndex(resolved.foamStyle));
            m.SetFloat("_FoamStrength", resolved.foamStrength);
            m.SetFloat("_FoamBand", resolved.foamBandWidthM);
            m.SetFloat("_FoamPersistence", resolved.foamPersistenceS);
            m.SetFloat("_WaveHeight", resolved.waveScale);
            m.SetFloat("_Choppiness", resolved.choppiness);
            m.SetFloat("_FlowSpeed", resolved.flowSpeedScale);
            m.SetFloat("_Clarity", resolved.clarity);
            m.SetFloat("_GodRayStrength", resolved.godRayStrength);
            m.SetFloat("_UnderwaterClarity", resolved.underwaterClarity);
        }
        private Material ResolveWaterMaterialForRenderer(Renderer r, Material imported, int body)
        {
            var records = Manifest.water;
            var src = _waterMaterial != null ? _waterMaterial : imported;
            if (records == null || records.Length == 0) return src;
            if (body < 0 || body >= records.Length) throw new FormatException("Invalid water bodyIndex");
            bool hasSkyExp = AshfoxWorldBatch.ReadAshfoxHasSkyExposure(r.transform);
            var ripple = imported != null && imported.HasProperty("_BumpMap") ? imported.GetTexture("_BumpMap") : null;
            bool custom = _waterMaterial != null;
            string key = "water:" + body + "|" + hasSkyExp + "|" + ripple?.GetInstanceID() + "|" + _waterMaterial?.GetInstanceID();
            if (!_sharedChunkMaterials.TryGetValue(key, out var variant) || variant == null)
            {
                var water = custom ? new Material(src) : new Material(Shader.Find("Ashfox/WorldWater"));
                variant = _ownedChunkMaterials.Track(water);
                variant.enableInstancing = true;
                if (!custom && ripple != null) variant.SetTexture("_RippleMap", ripple);
                variant.SetFloat("_HasRippleMap", variant.GetTexture("_RippleMap") != null ? 1f : 0f);
                variant.SetFloat("_AshfoxHasSkyExposure", hasSkyExp ? 1f : 0f);
                BindWaterMaterial(records[body], variant);
                _sharedChunkMaterials[key] = variant;
            }
            return variant;
        }
        private void BindWaterRendererMaterials(Renderer r)
        {
            var bodies = r.GetComponent<AshfoxNodeMeta>()?.waterBodies;
            var mats = r.sharedMaterials;
            for (int i = 0; i < mats.Length; i++)
            {
                var mat = ResolveWaterMaterialForRenderer(r, mats[i], bodies == null || i >= bodies.Length ? 0 : bodies[i]);
                mats[i] = mat;
                if (mat != null && _waterMatSet.Add(mat)) { _waterMaterials.Add(mat); ApplyWaterAtmosphere(mat); }
            }
            r.sharedMaterials = mats;
        }
        private static bool IsUnderInteriorProps(Transform t, Transform stop) =>
            AshfoxWorldBatch.IsUnderRole(t, stop, "interior_props");
        private static bool IsHorizonOrLod2(Renderer r, Transform stop = null) =>
            AshfoxWorldBatch.IsUnderLodTier(r.transform, stop, 2) ||
            AshfoxWorldBatch.IsUnderRole(r.transform, stop, "horizon") ||
            AshfoxWorldBatch.HasNoShadowMeta(r.transform, stop);
        // @ashfox:water-grid
        private void IndexAndShareScopeRenderers(GameObject scope, List<Renderer> waterOut, List<Renderer> floraOut)
        {
            if (scope == null) return;
            var foliageSh = Shader.Find("Ashfox/WorldFoliageMask");
            var leafSh = Shader.Find("Ashfox/WorldLeafBlock");
            foreach (var r in scope.GetComponentsInChildren<Renderer>(true))
            {
                if (r == null) continue;
                TrackCaster(r, false);
                string role = AshfoxWorldBatch.ReadAshfoxRole(r.transform);
                var meta = r.GetComponent<AshfoxNodeMeta>();
                if (role != "terrain" && meta?.hasLightBake == true) BindBakedSlots(r);
                if (IsWaterRenderer(r))
                {
                    r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    BindWaterRendererMaterials(r);
                    if (r.sharedMaterial != null && _waterMatSet.Add(r.sharedMaterial)) { _waterMaterials.Add(r.sharedMaterial); ApplyWaterAtmosphere(r.sharedMaterial); }
                    waterOut?.Add(r);
                    _waterRenderers.Add(r);
                    StampWaterMeshToGrid(r);
                    continue;
                }
                var mats = r.sharedMaterials;
                bool matsChanged = false;
                bool hasSkyExp = AshfoxWorldBatch.ReadAshfoxHasSkyExposure(r.transform);
                for (int i = 0; i < mats.Length; i++)
                {
                    var m = mats[i];
                    if (m == null) continue;
                    string key = CanonicalMaterialKey(r, m);
                    if (_sharedChunkMaterials.TryGetValue(key, out var canonical) && canonical != null)
                    {
                        if (!canonical.enableInstancing) canonical.enableInstancing = true;
                        if (m != canonical) { mats[i] = canonical; matsChanged = true; }
                    }
                    else
                    {
                        Material target;
                        if (role == "terrain" && !m.HasProperty("_BaseArr"))
                        {
                            target = _ownedChunkMaterials.Track(new Material(Shader.Find("Ashfox/WorldTerrainArray")) { name = m.name, enableInstancing = true });
                            target.SetFloat("_AshfoxHasSkyExposure", hasSkyExp ? 1f : 0f);
                            if (m.HasProperty("_OcclusionMap")) target.SetTexture("_AoLut", m.GetTexture("_OcclusionMap"));
                        }
                        else target = AshfoxWetBinding.BindChunkMaterial(m, hasSkyExp, m.HasProperty("_AshfoxHasSkyExposure"),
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
                        if ((role == "terrain" || target.HasProperty("_BaseArr")) && _terrainArrayMatSet.Add(target))
                        {
                            var atlases = meta?.surfaces;
                            BindSurface(target, (atlases != null && i < atlases.Length ? atlases[i] : null) ?? _terrainAtlas);
                        }
                        if (target != m) { mats[i] = target; matsChanged = true; }
                        else if (!target.enableInstancing) target.enableInstancing = true;
                        _sharedChunkMaterials[key] = target;
                    }
                }
                if (matsChanged) r.sharedMaterials = mats;
                if (IsUnderInteriorProps(r.transform, scope.transform))
                {
                    r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                    r.gameObject.layer = AshfoxInteriorPropLayer;
                }
                else if (IsHorizonOrLod2(r, scope.transform))
                {
                    r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                }
                string matName = r.sharedMaterial != null ? AshfoxWorldBatch.NormalizeMaterialName(r.sharedMaterial.name) : "";
                bool isGround = role == "flora_ground" || matName == "world_flora_mask";
                if (_sharedBaseArr != null) ApplyTerrainArraysToRenderer(r, _sharedBaseArr, _sharedOrmhArr, _sharedNormArr, AshfoxSdkTuning.PomHeightScale, AshfoxSdkTuning.PomFadeEndM);
                if (!IsFloraRenderer(r)) continue;
                bool isLeafBlock = role == "leaf_shell" || matName == "world_leaf_block";
                bool isScatter = matName == "world_scatter";
                if (!IsUnderInteriorProps(r.transform, scope.transform) && !IsHorizonOrLod2(r, scope.transform))
                    r.shadowCastingMode = isGround ? UnityEngine.Rendering.ShadowCastingMode.Off : UnityEngine.Rendering.ShadowCastingMode.On;
                r.receiveShadows = true;
                var targetSh = (isLeafBlock || isScatter) ? leafSh : foliageSh;
                if (targetSh != null && r.sharedMaterial != null && (r.sharedMaterial.shader != targetSh || isScatter))
                {
                    var src = r.sharedMaterial;
                    string floraKey = CanonicalMaterialKey(r, src) + "|flora_sh";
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
                        if (isLeafBlock || isScatter)
                        {
                            if (src.HasProperty("_BumpMap")) dst.SetTexture("_BumpMap", src.GetTexture("_BumpMap"));
                            if (src.HasProperty("_BumpScale")) dst.SetFloat("_BumpScale", src.GetFloat("_BumpScale"));
                            if (src.HasProperty("_MetallicGlossMap")) dst.SetTexture("_MetallicGlossMap", src.GetTexture("_MetallicGlossMap"));
                            if (src.HasProperty("_Glossiness")) dst.SetFloat("_Glossiness", src.GetFloat("_Glossiness")); else if (src.HasProperty("_Smoothness")) dst.SetFloat("_Glossiness", src.GetFloat("_Smoothness"));
                            if (src.HasProperty("_Metallic")) dst.SetFloat("_Metallic", src.GetFloat("_Metallic"));
                            if (isScatter) { dst.SetFloat("_IsOpaque", 1f); dst.renderQueue = (int)UnityEngine.Rendering.RenderQueue.Geometry; dst.SetOverrideTag("RenderType", "Opaque"); _scatterMaterials.Add(dst); ApplyScatterReflection(dst); }
                            else { dst.SetFloat("_IsOpaque", 0f); dst.SetFloat("_Cull", 0f); }
                        }
                        if (!isScatter) dst.SetFloat("_Cutoff", 0.5f);
                        var wt = AshfoxSdkTuning.WEATHER_TUNING;
                        float baseAmp = isGround ? wt.floraGroundAmp : wt.floraCanopyAmp;
                        _floraBaseAmp[dst] = baseAmp;
                        dst.SetFloat("_FloraAmp", Mathf.Clamp(baseAmp * _windSpeed, 0f, wt.floraMaxAmp));
                        dst.SetFloat("_FloraFreq", isGround ? wt.floraGroundFreq : wt.floraCanopyFreq);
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
        }
        public void ConfigureStaticHierarchy(GameObject root, byte[] glb = null)
        {
            if (_disposed || root == null) return;
            if (glb != null) AshfoxWorldBatch.AttachNodeMetaFromGlb(root, glb);
            IndexAndShareScopeRenderers(root, null, null);
            AshfoxWorldBatch.AttachLodGroups(root);
            AshfoxWorldBatch.CollectInteriorProps(root, _interiorPropNodes);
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
                r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;
                if (!IsWaterRenderer(r)) continue;
                BindWaterRendererMaterials(r);
                _waterRenderers.Add(r);
            }
        }
        // @ashfox:water-and-atmo
