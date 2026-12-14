        private static int UnzigzagByte(int v) => (v >> 1) ^ -(v & 1);

        public static byte[] DecodeMeshoptAttributesV0(byte[] src, int srcOffset, int srcLength, int count, int stride)
        {
            if (src == null || count <= 0 || stride <= 0 || srcLength < 1 + stride || srcOffset < 0 || srcOffset + srcLength > src.Length) return null;
            byte hdr = src[srcOffset];
            if ((hdr & 0xF0) != 0xA0 || (hdr & 0x0F) != 0) return null;
            int blockSize = Math.Min(256, (8192 / stride) & ~15);
            if (blockSize <= 0) return null;
            var dst = new byte[count * stride];
            var last = new byte[stride];
            int endOff = srcOffset + srcLength - stride;
            for (int i = 0; i < stride; i++) last[i] = src[endOff + i];
            int pos = srcOffset + 1;
            for (int b = 0; b < count; b += blockSize)
            {
                int n = Math.Min(blockSize, count - b);
                int nAligned = (n + 15) & ~15;
                int hBytes = ((nAligned >> 4) + 3) >> 2;
                for (int k = 0; k < stride; k++)
                {
                    int hStart = pos;
                    pos += hBytes;
                    int prev = last[k];
                    for (int g = 0; g < nAligned; g += 16)
                    {
                        int gIdx = g >> 4;
                        int bits = (src[hStart + (gIdx >> 2)] >> ((gIdx & 3) * 2)) & 3;
                        int lim = Math.Min(16, n - g);
                        if (bits == 0)
                        {
                            for (int j = 0; j < lim; j++) dst[(b + g + j) * stride + k] = (byte)prev;
                        }
                        else if (bits == 1)
                        {
                            int pack = pos; pos += 4;
                            for (int j = 0; j < 16; j++)
                            {
                                int d = (src[pack + (j >> 2)] >> (6 - (j & 3) * 2)) & 3;
                                if (d == 3) d = src[pos++];
                                prev = (prev + UnzigzagByte(d)) & 0xFF;
                                if (j < lim) dst[(b + g + j) * stride + k] = (byte)prev;
                            }
                        }
                        else if (bits == 2)
                        {
                            int pack = pos; pos += 8;
                            for (int j = 0; j < 16; j++)
                            {
                                int d = (src[pack + (j >> 1)] >> (4 - (j & 1) * 4)) & 15;
                                if (d == 15) d = src[pos++];
                                prev = (prev + UnzigzagByte(d)) & 0xFF;
                                if (j < lim) dst[(b + g + j) * stride + k] = (byte)prev;
                            }
                        }
                        else
                        {
                            for (int j = 0; j < 16; j++)
                            {
                                int d = src[pos++];
                                prev = (prev + UnzigzagByte(d)) & 0xFF;
                                if (j < lim) dst[(b + g + j) * stride + k] = (byte)prev;
                            }
                        }
                    }
                    last[k] = (byte)prev;
                }
            }
            return dst;
        }

        private static float[] ReadVertexStream(AshfoxGltfNodeDocument doc, byte[] glb, int binOffset, int binLength, int accIdx, int width, bool exposure = false, bool packed = false)
        {
            if (doc?.accessors == null || doc.bufferViews == null || accIdx < 0 || accIdx >= doc.accessors.Length) return null;
            var acc = doc.accessors[accIdx];
            if (acc == null || acc.bufferView < 0 || acc.bufferView >= doc.bufferViews.Length || acc.count <= 0) return null;
            var bv = doc.bufferViews[acc.bufferView];
            if (bv == null) return null;
            byte[] data;
            int dataBase;
            int dataLen;
            int stride = bv.byteStride;
            var mo = bv.extensions?.EXT_meshopt_compression;
            if (mo != null && mo.mode == "ATTRIBUTES" && mo.byteLength > 0)
            {
                int moStride = mo.byteStride > 0 ? mo.byteStride : 4;
                int moCount = mo.count > 0 ? mo.count : acc.count;
                data = DecodeMeshoptAttributesV0(glb, binOffset + mo.byteOffset, mo.byteLength, moCount, moStride);
                if (data == null) return null;
                dataBase = 0; dataLen = data.Length; stride = moStride;
            }
            else
            {
                if (bv.byteOffset < 0 || bv.byteOffset + bv.byteLength > binLength) return null;
                data = glb; dataBase = binOffset + bv.byteOffset; dataLen = bv.byteLength;
            }
            int elemBytes = acc.componentType == 5121 ? 1 : (acc.componentType == 5123 ? 2 : 4);
            if (stride <= 0) stride = elemBytes * width;
            if (packed && (acc.componentType != 5121 || acc.normalized || acc.type != "VEC4")) return null;
            if (!packed && !exposure && acc.componentType != 5126) return null;
            int channels = width;
            var vals = new float[acc.count * channels];
            for (int i = 0; i < vals.Length; i++)
            {
                int rel = acc.byteOffset + (i / channels) * stride + (i % channels) * elemBytes;
                if (rel < 0 || rel + elemBytes > dataLen) return null;
                int o = dataBase + rel;
                if (acc.componentType == 5121) vals[i] = packed ? data[o] : acc.normalized ? data[o] / 255f : Mathf.Clamp01(data[o]);
                else if (acc.componentType == 5123) { ushort u = BitConverter.ToUInt16(data, o); vals[i] = acc.normalized ? u / 65535f : Mathf.Clamp01(u); }
                else vals[i] = exposure ? Mathf.Clamp01(BitConverter.ToSingle(data, o)) : BitConverter.ToSingle(data, o);
            }
            return vals;
        }

        // Bind unmodified glTF flow, bypassing texture-coordinate V inversion.
        private static void BindWaterMotion(Mesh mesh, AshfoxGltfMesh source, AshfoxGltfNodeDocument doc, byte[] glb, int offset, int length)
        {
            var impacts = new List<Vector2>(mesh.vertexCount);
            var waves = new List<Vector4>(mesh.vertexCount);
            var motion = new List<Vector4>(mesh.vertexCount);
            foreach (var prim in source.primitives)
            {
                var a = prim.attributes;
                var flow = ReadVertexStream(doc, glb, offset, length, a.TEXCOORD_1, 2);
                var depth = ReadVertexStream(doc, glb, offset, length, a._WATER_DEPTH, 1);
                var mask = ReadVertexStream(doc, glb, offset, length, a._WATER_CASCADE, 3);
                var look = ReadVertexStream(doc, glb, offset, length, a._WATER_MOTION, 3);
                if (depth == null || flow?.Length != depth.Length * 2 || mask?.Length != depth.Length * 3 || look?.Length != mask.Length)
                    throw new FormatException("Invalid world water streams.");
                for (int i = 0; i < depth.Length; i++)
                {
                    impacts.Add(new Vector2(mask[i*3+2], 0));
                    waves.Add(new Vector4(flow[i*2], flow[i*2+1], depth[i], look[i*3+2]));
                    motion.Add(new Vector4(look[i*3], look[i*3+1], mask[i*3], mask[i*3+1]));
                }
            }
            if (waves.Count != mesh.vertexCount) throw new FormatException("Water mesh vertex count mismatch.");
            mesh.SetUVs(3, waves);
            mesh.SetUVs(4, motion);
            mesh.SetUVs(6, impacts);
        }

        // One-based slots leave zero for vertices outside the atlas, including other primitives.
        private static int AtlasSlot(float[] rects, float[] bounds, int i)
        {
            float u = (bounds[i] + bounds[i+2]) * .5f;
            float v = (bounds[i+1] + bounds[i+3]) * .5f;
            for (int j = 0; j < rects.Length; j += 4)
                if (u >= rects[j] && v >= rects[j+1] && u <= rects[j]+rects[j+2] && v <= rects[j+1]+rects[j+3])
                    return j / 4 + 1;
            return 0;
        }

        private static bool BindSkyExposureOnTransform(Transform tr, AshfoxGltfNodeDocument doc, byte[] glb, int binOffset, int binLength, int meshIdx)
        {
            if (tr == null || doc?.meshes == null || meshIdx < 0 || meshIdx >= doc.meshes.Length) return false;
            var gltfMesh = doc.meshes[meshIdx];
            if (gltfMesh?.primitives == null || gltfMesh.primitives.Length == 0) return false;
            var mf = tr.GetComponent<MeshFilter>();
            var mesh = mf != null ? mf.sharedMesh : null;
            if (mesh == null) return false;
            int totalVerts = mesh.vertexCount;
            if (totalVerts <= 0) return false;
            if (gltfMesh.primitives[0]?.attributes?._WATER_MOTION >= 0)
            {
                BindWaterMotion(mesh, gltfMesh, doc, glb, binOffset, binLength);
                var waterMeta = tr.GetComponent<AshfoxNodeMeta>() ?? tr.gameObject.AddComponent<AshfoxNodeMeta>();
                waterMeta.waterBodies = Array.ConvertAll(gltfMesh.primitives, prim =>
                    prim.material >= 0 && prim.material < doc.materials.Length
                        ? doc.materials[prim.material]?.extras?.ashfoxWater?.bodyIndex ?? 0 : 0);
            }
            int vertexOffset = 0;
            var slots = new List<Vector4>();
            var bake = new List<Vector4>();
            var sky = new List<Vector4>(totalVerts);
            var metadata = tr.GetComponent<AshfoxNodeMeta>() ?? tr.gameObject.AddComponent<AshfoxNodeMeta>();
            metadata.surfaces = Array.ConvertAll(gltfMesh.primitives, prim =>
                prim.material >= 0 && prim.material < doc.materials.Length ? doc.materials[prim.material]?.extras?.ashfoxTerrainArray : null);
            for (int p = 0; p < gltfMesh.primitives.Length; p++)
            {
                var prim = gltfMesh.primitives[p];
                int accIdx = prim?.attributes != null ? prim.attributes._SKY_EDGE : -1;
                int posIdx = prim?.attributes != null ? prim.attributes.POSITION : -1;
                if (posIdx < 0 || posIdx >= doc.accessors.Length) return false;
                int count = doc.accessors[posIdx].count;
                var part = accIdx < 0 ? null : ReadVertexStream(doc, glb, binOffset, binLength, accIdx, 4, true);
                if (accIdx >= 0 && (part == null || part.Length != count * 4)) return false;
                if (part != null)
                {
                    while (sky.Count < vertexOffset) sky.Add(new Vector4(1,-1,0,0));
                    for (int j = 0; j < part.Length; j += 4)
                        sky.Add(new Vector4(part[j],part[j+1],part[j+2],part[j+3]));
                }
                var rects = metadata.surfaces[p]?.surfaceRects;
                if (rects != null && prim.attributes._POM_BOUNDS >= 0)
                {
                    var bounds = ReadVertexStream(doc, glb, binOffset, binLength, prim.attributes._POM_BOUNDS, 4, true);
                    if (bounds?.Length != count * 4 || rects.Length % 4 != 0 || rects.Length > 1024)
                        throw new FormatException("Invalid surface atlas bounds");
                    while (slots.Count < vertexOffset) slots.Add(default);
                    for (int j = 0; j < bounds.Length; j += 4)
                        slots.Add(new Vector4(AtlasSlot(rects, bounds, j), 0, 0, 0));
                }
                int light = prim.attributes._LIGHT_ST;
                if (light >= 0)
                {
                    var values4 = ReadVertexStream(doc, glb, binOffset, binLength, light, 4, false, true);
                    if (values4 == null || values4.Length != count * 4) throw new FormatException("Invalid _LIGHT_ST");
                    while (bake.Count < vertexOffset) bake.Add(default);
                    for (int j = 0; j < values4.Length; j += 4)
                        bake.Add(new Vector4(values4[j], values4[j+1], values4[j+2], values4[j+3]));
                }
                vertexOffset += count;
            }
            if (slots.Count > 0)
            {
                if (vertexOffset != totalVerts) throw new FormatException("_POM_BOUNDS mesh vertex count mismatch");
                while (slots.Count < totalVerts) slots.Add(default);
                mesh.SetUVs(3, slots);
            }
            if (bake.Count > 0)
            {
                if (vertexOffset != totalVerts) throw new FormatException("_LIGHT_ST mesh vertex count mismatch");
                while (bake.Count < totalVerts) bake.Add(default);
                mesh.SetUVs(5, bake);
                metadata.hasLightBake = true;
            }
            if (sky.Count == 0 || vertexOffset != totalVerts) return false;
            while (sky.Count < totalVerts) sky.Add(new Vector4(1,-1,0,0));
            mesh.SetUVs(7, sky);
            var existingUv2 = new List<Vector2>();
            mesh.GetUVs(2, existingUv2);
            var outUv2 = new List<Vector2>(totalVerts);
            for (int i = 0; i < totalVerts; i++)
            {
                float keepY = i < existingUv2.Count ? existingUv2[i].y : 0f;
                outUv2.Add(new Vector2(sky[i].y, keepY));
            }
            mesh.SetUVs(2, outUv2);
            var meta = tr.GetComponent<AshfoxNodeMeta>() ?? tr.gameObject.AddComponent<AshfoxNodeMeta>();
            meta.ashfoxHasSkyExposure = true;
            return true;
        }

        public static int BindSkyExposureFromGlb(GameObject root, byte[] glb)
        {
            if (root == null || glb == null || glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67u) return 0;
            int jsonLength = (int)BitConverter.ToUInt32(glb, 12);
            if (BitConverter.ToUInt32(glb, 16) != 0x4E4F534Au || jsonLength <= 0 || 20 + jsonLength > glb.Length) return 0;
            int binHeader = 20 + jsonLength;
            int binOffset = 0, binLength = 0;
            if (binHeader + 8 <= glb.Length && BitConverter.ToUInt32(glb, binHeader + 4) == 0x004E4942u)
            {
                binLength = (int)BitConverter.ToUInt32(glb, binHeader);
                binOffset = binHeader + 8;
                if (binOffset + binLength > glb.Length) binLength = Math.Max(0, glb.Length - binOffset);
            }
            var json = Encoding.UTF8.GetString(glb, 20, jsonLength);
            // JsonUtility cannot deserialize nested numeric arrays. Flatten only atlas rectangles.
            if (json.Contains("\"rects\""))
                json = System.Text.RegularExpressions.Regex.Replace(json, @"""rects""\s*:\s*\[((?:\s*\[[0-9eE.,+\s-]+\]\s*,?)+)\]",
                    m => "\"surfaceRects\":[" + m.Groups[1].Value.Replace("[","").Replace("]","") + "]");
            var doc = JsonUtility.FromJson<AshfoxGltfNodeDocument>(json);
            if (doc?.nodes == null || doc.nodes.Length == 0 || doc.meshes == null || doc.meshes.Length == 0) return 0;
            var rootIndices = ResolveSceneRootIndices(doc);
            if (rootIndices.Length == 0) return 0;
            int bound = 0;
            void Walk(Transform tr, int nodeIdx)
            {
                if (tr == null || nodeIdx < 0 || nodeIdx >= doc.nodes.Length) return;
                var gn = doc.nodes[nodeIdx];
                if (gn == null) return;
                if (gn.mesh >= 0 && BindSkyExposureOnTransform(tr, doc, glb, binOffset, binLength, gn.mesh)) bound++;
                if (gn.children == null || gn.children.Length == 0) return;
                var used = new HashSet<int>();
                for (int i = 0; i < gn.children.Length; i++)
                {
                    int ci = gn.children[i];
                    if (ci < 0 || ci >= doc.nodes.Length) continue;
                    var ch = FindChildForGltfNode(tr, doc.nodes[ci]?.name, i, used);
                    if (ch != null) Walk(ch, ci);
                }
            }
            var container = root.transform;
            if (rootIndices.Length == 1 && rootIndices[0] >= 0 && rootIndices[0] < doc.nodes.Length)
            {
                string singleName = doc.nodes[rootIndices[0]]?.name;
                if (!string.IsNullOrEmpty(singleName) && string.Equals(container.name, singleName, StringComparison.Ordinal))
                {
                    Walk(container, rootIndices[0]);
                    return bound;
                }
            }
            if (container.childCount == 1)
            {
                var onlyChild = container.GetChild(0);
                bool matchesRoot = false;
                foreach (int ri in rootIndices)
                    if (ri >= 0 && ri < doc.nodes.Length && !string.IsNullOrEmpty(doc.nodes[ri]?.name) && string.Equals(onlyChild.name, doc.nodes[ri].name, StringComparison.Ordinal))
                        matchesRoot = true;
                if (!matchesRoot && onlyChild.childCount > 0) container = onlyChild;
            }
            var rootUsed = new HashSet<int>();
            for (int i = 0; i < rootIndices.Length; i++)
            {
                int ri = rootIndices[i];
                if (ri < 0 || ri >= doc.nodes.Length) continue;
                var ch = FindChildForGltfNode(container, doc.nodes[ri]?.name, i, rootUsed);
                if (ch != null) Walk(ch, ri);
            }
            return bound;
        }

        public static bool ReadAshfoxHasSkyExposure(Transform t)
        {
            if (t == null) return false;
            var meta = t.GetComponent<AshfoxNodeMeta>();
            return meta != null && meta.ashfoxHasSkyExposure;
        }

        public static int AttachNodeMetaFromGlb(GameObject root, byte[] glb)
        {
            if (root == null || glb == null || glb.Length < 20 || BitConverter.ToUInt32(glb, 0) != 0x46546C67u) return 0;
            int jsonLength = (int)BitConverter.ToUInt32(glb, 12);
            if (BitConverter.ToUInt32(glb, 16) != 0x4E4F534Au || jsonLength <= 0 || 20 + jsonLength > glb.Length) return 0;
            int stamped = AttachNodeMetaFromGltfJson(root, Encoding.UTF8.GetString(glb, 20, jsonLength));
            BindSkyExposureFromGlb(root, glb);
            return stamped;
        }

        private static Transform FindChildForGltfNode(Transform parent, string nodeName, int slotIndex, HashSet<int> used)
        {
            if (parent == null) return null;
            int count = parent.childCount;
            if (!string.IsNullOrEmpty(nodeName))
            {
                for (int i = 0; i < count; i++)
                {
                    if (used.Contains(i)) continue;
                    var ch = parent.GetChild(i);
                    if (ch != null && string.Equals(ch.name, nodeName, StringComparison.Ordinal))
                    {
                        used.Add(i);
                        return ch;
                    }
                }
            }
            if (slotIndex >= 0 && slotIndex < count && !used.Contains(slotIndex))
            {
                used.Add(slotIndex);
                return parent.GetChild(slotIndex);
            }
            return null;
        }

        private static void ApplyNodeMetaRecursive(Transform tr, AshfoxGltfNode[] nodes, int nodeIdx, ref int stamped)
        {
            if (tr == null || nodeIdx < 0 || nodeIdx >= nodes.Length) return;
            var node = nodes[nodeIdx];
            if (node == null) return;
            var ex = node.extras;
            if (ex != null && (ex.ashfoxTier >= 0 || !string.IsNullOrEmpty(ex.ashfoxRole) || !ex.ashfoxCastShadow))
            {
                StampNodeMeta(tr, ex.ashfoxRole, ex.ashfoxTier, ex.ashfoxCastShadow ? (bool?)null : false);
                stamped++;
            }
            if (ex?.ashfoxRole == "scatter_solid" && node.extensions?.EXT_mesh_gpu_instancing?.attributes != null)
            {
                var meta = tr.GetComponent<AshfoxNodeMeta>() ?? tr.gameObject.AddComponent<AshfoxNodeMeta>();
                meta.ashfoxInstancedScatter = true;
            }
            if (node.children == null || node.children.Length == 0) return;
            var used = new HashSet<int>();
            for (int i = 0; i < node.children.Length; i++)
            {
                int childIdx = node.children[i];
                if (childIdx < 0 || childIdx >= nodes.Length) continue;
                var childTr = FindChildForGltfNode(tr, nodes[childIdx]?.name, i, used);
                if (childTr != null) ApplyNodeMetaRecursive(childTr, nodes, childIdx, ref stamped);
            }
        }

        private static int[] ResolveSceneRootIndices(AshfoxGltfNodeDocument doc)
        {
            if (doc.scenes != null && doc.scenes.Length > 0)
            {
                int si = Mathf.Clamp(doc.scene, 0, doc.scenes.Length - 1);
                var sc = doc.scenes[si];
                if (sc?.nodes != null && sc.nodes.Length > 0) return sc.nodes;
            }
            var hasParent = new HashSet<int>();
            foreach (var n in doc.nodes)
                if (n?.children != null)
                    foreach (int c in n.children) hasParent.Add(c);
            var roots = new List<int>();
            for (int i = 0; i < doc.nodes.Length; i++)
                if (!hasParent.Contains(i)) roots.Add(i);
            return roots.ToArray();
        }

        public static int AttachNodeMetaFromGltfJson(GameObject root, string json)
        {
            if (root == null || string.IsNullOrEmpty(json)) return 0;
            var doc = JsonUtility.FromJson<AshfoxGltfNodeDocument>(json);
            if (doc?.nodes == null || doc.nodes.Length == 0) return 0;
            var rootIndices = ResolveSceneRootIndices(doc);
            if (rootIndices.Length == 0) return 0;
            int stamped = 0;
            var container = root.transform;
            if (rootIndices.Length == 1 && rootIndices[0] >= 0 && rootIndices[0] < doc.nodes.Length)
            {
                string singleName = doc.nodes[rootIndices[0]]?.name;
                if (!string.IsNullOrEmpty(singleName) && string.Equals(container.name, singleName, StringComparison.Ordinal))
                {
                    ApplyNodeMetaRecursive(container, doc.nodes, rootIndices[0], ref stamped);
                    return stamped;
                }
            }
            if (container.childCount == 1)
            {
                var onlyChild = container.GetChild(0);
                bool matchesRoot = false;
                foreach (int ri in rootIndices)
                    if (ri >= 0 && ri < doc.nodes.Length && !string.IsNullOrEmpty(doc.nodes[ri]?.name) && string.Equals(onlyChild.name, doc.nodes[ri].name, StringComparison.Ordinal))
                        matchesRoot = true;
                if (!matchesRoot && onlyChild.childCount > 0) container = onlyChild;
            }
            var used = new HashSet<int>();
            for (int i = 0; i < rootIndices.Length; i++)
            {
                int ri = rootIndices[i];
                if (ri < 0 || ri >= doc.nodes.Length) continue;
                var childTr = FindChildForGltfNode(container, doc.nodes[ri]?.name, i, used);
                if (childTr != null) ApplyNodeMetaRecursive(childTr, doc.nodes, ri, ref stamped);
            }
            return stamped;
        }
