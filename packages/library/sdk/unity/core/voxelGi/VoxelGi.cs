using System;
using System.Collections.Generic;
using System.IO;
using UnityEngine;

namespace Ashfox.Sdk.VoxelGi
{
    public struct VoxelGiSample
    {
        public float R;
        public float G;
        public float B;
        public float SkyVisibility;
        public bool Valid;

        public static VoxelGiSample Neutral => new VoxelGiSample
        {
            R = 0f,
            G = 0f,
            B = 0f,
            SkyVisibility = 1f,
            Valid = false
        };
    }

    public sealed class VoxelGiBrick
    {
        public readonly int Cx;
        public readonly int Cy;
        public readonly int Cz;
        public readonly float CellScaleM;
        public readonly Vector3 BoundsMin;
        public readonly Vector3 BoundsMax;
        public readonly bool StaticBounceExcluded;
        public bool BakedSh;
        public readonly float[] Opacity = new float[AshfoxVoxelGi.CellCount];
        public readonly float[] Transmittance = new float[AshfoxVoxelGi.CellCount];
        public readonly float[] SkyVisibility = new float[AshfoxVoxelGi.CellCount];
        public readonly float[] Albedo = new float[AshfoxVoxelGi.CellCount * 3];
        public readonly float[] Emissive = new float[AshfoxVoxelGi.CellCount * 3];
        public readonly float[] ShR = new float[AshfoxVoxelGi.CellCount * 4];
        public readonly float[] ShG = new float[AshfoxVoxelGi.CellCount * 4];
        public readonly float[] ShB = new float[AshfoxVoxelGi.CellCount * 4];
        public bool Valid = true;

        public VoxelGiBrick(int cx, int cy, int cz, float cellScaleM, bool staticBounceExcluded = true)
            : this(cx, cy, cz, cellScaleM, Vector3.zero, Vector3.zero, staticBounceExcluded)
        {
        }

        public VoxelGiBrick(int cx, int cy, int cz, float cellScaleM, Vector3 boundsMin, Vector3 boundsMax, bool staticBounceExcluded = true)
        {
            if (cellScaleM <= 0f || float.IsNaN(cellScaleM) || float.IsInfinity(cellScaleM))
                throw new ArgumentOutOfRangeException(nameof(cellScaleM), "Cell scale must be positive finite.");
            Cx = cx;
            Cy = cy;
            Cz = cz;
            CellScaleM = cellScaleM;
            BoundsMin = boundsMin;
            BoundsMax = boundsMax;
            StaticBounceExcluded = staticBounceExcluded;
            for (int i = 0; i < SkyVisibility.Length; i++) SkyVisibility[i] = 1f;
        }
    }

    /// <summary>
    /// Native Unity 6 Voxel GI haloed-brick LPV pool (Track A, #3047).
    /// Preallocates ARGBHalf ping-pong slice RenderTextures (800 x 80) matching Three.js RGBA16F
    /// and Godot 4 RGBAH with zero Texture3D allocations and sign-safe integer brick keys.
    /// </summary>
    public sealed class AshfoxVoxelGi : IDisposable
    {
        public const int SchemaVersion = 1;
        public const int BrickCore = 8;
        public const int BrickHalo = 1;
        public const int BrickStride = 10;
        public const int CellCount = 1000;
        public const int SliceWidth = 100;
        public const int SliceHeight = 10;
        public const int AtlasCols = 8;
        public const int AtlasRows = 8;
        public const int MaxBricks = 64;
        public const int AtlasWidth = 800;
        public const int AtlasHeight = 80;

        public const int PayloadVersion = 1;
        public const int PayloadHeaderBytes = 28;
        public const int PayloadBrickHeaderBytes = 48;
        public const int PayloadChannelLayout = 1;
        public const int PayloadFloatsPerCell = 18;
        public const int PayloadBrickBytes = PayloadBrickHeaderBytes + CellCount * PayloadFloatsPerCell * 4;
        private static readonly byte[] PayloadMagic = { 65, 71, 73, 66 };

        public const float LpvShC0 = 0.28209479f;
        public const float LpvShC1 = 0.48860251f;
        public const float LpvCosC0 = 0.88622693f;
        public const float LpvCosC1 = 1.02332671f;
        public const float LpvDirectWeight = 0.25f;
        public const float LpvSideWeight = 0.125f;
        public const float LpvBounceReflect = 0.65f;

        private static readonly Vector3Int[] Dirs6 =
        {
            new Vector3Int(1, 0, 0), new Vector3Int(-1, 0, 0),
            new Vector3Int(0, 1, 0), new Vector3Int(0, -1, 0),
            new Vector3Int(0, 0, 1), new Vector3Int(0, 0, -1)
        };

        private static readonly Vector3Int[] BorderAxes =
        {
            new Vector3Int(1, 0, 0),
            new Vector3Int(0, 1, 0),
            new Vector3Int(0, 0, 1)
        };

        private readonly Dictionary<Vector3Int, VoxelGiBrick> _bricks = new Dictionary<Vector3Int, VoxelGiBrick>();
        private readonly Dictionary<Vector3Int, int> _slots = new Dictionary<Vector3Int, int>();
        private readonly Stack<int> _freeSlots = new Stack<int>(MaxBricks);
        private readonly List<Vector3Int> _dirtyQueue = new List<Vector3Int>();
        private readonly RenderTexture[] _shSlices = new RenderTexture[6];
        private readonly Color[] _packedPixels = new Color[AtlasWidth * AtlasHeight];
        private Texture2D _packedTex;
        private Vector3 _origin = Vector3.zero;
        private float _cellScaleM = 1f;
        private readonly float[] _tmpR = new float[CellCount * 4];
        private readonly float[] _tmpG = new float[CellCount * 4];
        private readonly float[] _tmpB = new float[CellCount * 4];
        private string _tier;
        private bool _disposed;

        public AshfoxVoxelGi(string initialTier = "high")
        {
            _tier = NormalizeTier(initialTier);
            for (int i = MaxBricks - 1; i >= 0; i--) _freeSlots.Push(i);
            for (int i = 0; i < _shSlices.Length; i++)
            {
                var rt = new RenderTexture(AtlasWidth, AtlasHeight, 0, RenderTextureFormat.ARGBHalf);
                rt.filterMode = FilterMode.Point;
                rt.wrapMode = TextureWrapMode.Clamp;
                rt.Create();
                _shSlices[i] = rt;
            }
            _packedTex = new Texture2D(AtlasWidth, AtlasHeight, TextureFormat.RGBAHalf, false, true)
            {
                filterMode = FilterMode.Point,
                wrapMode = TextureWrapMode.Clamp
            };
            _packedTex.SetPixels(_packedPixels);
            _packedTex.Apply(false, false);
        }

        public string Tier => _tier;
        public int ActiveBrickCount => _bricks.Count;
        public Vector3 Origin => _origin;
        public float CellScaleM => _cellScaleM;
        public Texture2D PackedTexture => _packedTex;
        public bool HasBrick(int cx, int cy, int cz) => _bricks.ContainsKey(new Vector3Int(cx, cy, cz));
        public int GetBrickSlot(int cx, int cy, int cz) =>
            _slots.TryGetValue(new Vector3Int(cx, cy, cz), out int slot) ? slot : -1;

        public static string ChunkGiPath(int cx, int cz) => $"chunks/c_{cx}_{cz}.gi.bin";

        private static bool IsFiniteVec3(float[] v) =>
            v != null && v.Length == 3 && float.IsFinite(v[0]) && float.IsFinite(v[1]) && float.IsFinite(v[2]);

        public static string ValidateChunkMeta(
            int cx,
            int cz,
            string giBinPath,
            bool hasGiBrickCount,
            int giBrickCount,
            bool hasVoxelGi,
            int schemaVersion,
            int metaCx,
            int metaCz,
            float cellScaleM,
            float[] boundsMin,
            float[] boundsMax,
            int brickCore,
            int brickHalo)
        {
            if (!string.IsNullOrEmpty(giBinPath) && giBinPath != ChunkGiPath(cx, cz))
                return $"Voxel GI path mismatch: {giBinPath} != {ChunkGiPath(cx, cz)}";
            if (hasGiBrickCount)
            {
                if (giBrickCount <= 0) return "Voxel GI brickCount must be a positive integer";
                if (string.IsNullOrEmpty(giBinPath)) return "Voxel GI brickCount declared without giBinPath";
            }
            if (hasVoxelGi)
            {
                if (schemaVersion != SchemaVersion) return $"Unsupported voxelGi schemaVersion: {schemaVersion}";
                if (metaCx != cx || metaCz != cz) return "Voxel GI metadata chunk coordinates mismatch";
                if (!float.IsFinite(cellScaleM) || cellScaleM <= 0f) return "Voxel GI metadata cellScaleM must be positive finite";
                if (!IsFiniteVec3(boundsMin) || !IsFiniteVec3(boundsMax)) return "Voxel GI metadata bounds must be finite vec3";
                for (int i = 0; i < 3; i++)
                    if (boundsMax[i] < boundsMin[i]) return "Voxel GI metadata boundsMax < boundsMin";
                if (brickCore != BrickCore || brickHalo != BrickHalo) return "Voxel GI metadata brick dimensions mismatch";
            }
            return null;
        }

        private static ushort ReadU16Le(byte[] b, int o) => (ushort)(b[o] | (b[o + 1] << 8));
        private static uint ReadU32Le(byte[] b, int o) =>
            (uint)(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24));
        private static int ReadI32Le(byte[] b, int o) => unchecked((int)ReadU32Le(b, o));
        private static float ReadF32Le(byte[] b, int o) => BitConverter.Int32BitsToSingle(ReadI32Le(b, o));

        private static void ReadF32Channel(byte[] bytes, ref int off, float[] dst, string label)
        {
            for (int i = 0; i < dst.Length; i++)
            {
                float v = ReadF32Le(bytes, off + i * 4);
                if (!float.IsFinite(v))
                    throw new InvalidDataException($"Voxel GI payload: non-finite {label}[{i}]");
                dst[i] = v;
            }
            off += dst.Length * 4;
        }

        public static VoxelGiBrick[] DecodePayload(byte[] bytes, int expectedCx, int expectedCz)
        {
            if (bytes == null || bytes.Length < PayloadHeaderBytes)
                throw new InvalidDataException("Voxel GI payload: missing or truncated header");
            for (int i = 0; i < PayloadMagic.Length; i++)
                if (bytes[i] != PayloadMagic[i])
                    throw new InvalidDataException("Voxel GI payload: invalid magic");
            if (ReadU16Le(bytes, 4) != PayloadVersion)
                throw new InvalidDataException("Voxel GI payload: unsupported version");
            if (ReadU16Le(bytes, 6) != BrickCore || ReadU16Le(bytes, 8) != BrickHalo || ReadU16Le(bytes, 10) != BrickStride)
                throw new InvalidDataException("Voxel GI payload: brick dimensions mismatch");
            if (ReadU16Le(bytes, 12) != PayloadChannelLayout)
                throw new InvalidDataException("Voxel GI payload: unsupported channel layout");
            if (ReadU16Le(bytes, 14) != 0)
                throw new InvalidDataException("Voxel GI payload: unsupported flags");
            int chunkCx = ReadI32Le(bytes, 16);
            int chunkCz = ReadI32Le(bytes, 20);
            if (chunkCx != expectedCx || chunkCz != expectedCz)
                throw new InvalidDataException($"Voxel GI payload: chunk coordinate mismatch ({chunkCx},{chunkCz} != {expectedCx},{expectedCz})");
            uint brickCount = ReadU32Le(bytes, 24);
            long expectedBytes = PayloadHeaderBytes + (long)brickCount * PayloadBrickBytes;
            if (brickCount == 0 || expectedBytes != bytes.LongLength)
                throw new InvalidDataException($"Voxel GI payload: byte length {bytes.Length}, expected {expectedBytes}");
            var seen = new HashSet<Vector3Int>((int)brickCount);
            var outBricks = new VoxelGiBrick[brickCount];
            int off = PayloadHeaderBytes;
            for (uint bi = 0; bi < brickCount; bi++)
            {
                int bx = ReadI32Le(bytes, off);
                int by = ReadI32Le(bytes, off + 4);
                int bz = ReadI32Le(bytes, off + 8);
                var key = new Vector3Int(bx, by, bz);
                if (!seen.Add(key))
                    throw new InvalidDataException($"Voxel GI payload: duplicate brick coordinate ({bx},{by},{bz})");
                float cellScale = ReadF32Le(bytes, off + 12);
                var bmin = new Vector3(ReadF32Le(bytes, off + 16), ReadF32Le(bytes, off + 20), ReadF32Le(bytes, off + 24));
                var bmax = new Vector3(ReadF32Le(bytes, off + 28), ReadF32Le(bytes, off + 32), ReadF32Le(bytes, off + 36));
                byte validB = bytes[off + 40];
                byte staticB = bytes[off + 41];
                ushort reserved = ReadU16Le(bytes, off + 42);
                uint cellCnt = ReadU32Le(bytes, off + 44);
                if (!float.IsFinite(cellScale) || cellScale <= 0f)
                    throw new InvalidDataException($"Voxel GI payload brick[{bi}]: invalid cellScaleM");
                if (!float.IsFinite(bmin.x) || !float.IsFinite(bmin.y) || !float.IsFinite(bmin.z) ||
                    !float.IsFinite(bmax.x) || !float.IsFinite(bmax.y) || !float.IsFinite(bmax.z) ||
                    bmax.x < bmin.x || bmax.y < bmin.y || bmax.z < bmin.z)
                    throw new InvalidDataException($"Voxel GI payload brick[{bi}]: invalid bounds");
                if (validB != 1 || staticB > 1 || reserved != 0 || cellCnt != CellCount)
                    throw new InvalidDataException($"Voxel GI payload brick[{bi}]: invalid header flags or cellCount");
                off += PayloadBrickHeaderBytes;
                var brick = new VoxelGiBrick(bx, by, bz, cellScale, bmin, bmax, staticB == 1) { BakedSh = true };
                ReadF32Channel(bytes, ref off, brick.Opacity, "opacity");
                ReadF32Channel(bytes, ref off, brick.Transmittance, "transmittance");
                ReadF32Channel(bytes, ref off, brick.SkyVisibility, "skyVisibility");
                ReadF32Channel(bytes, ref off, brick.Albedo, "albedo");
                ReadF32Channel(bytes, ref off, brick.ShR, "shR");
                ReadF32Channel(bytes, ref off, brick.ShG, "shG");
                ReadF32Channel(bytes, ref off, brick.ShB, "shB");
                outBricks[bi] = brick;
            }
            return outBricks;
        }

        private readonly List<Vector3Int> _keyScratch = new List<Vector3Int>(MaxBricks);

        public int FillBrickKeys(Vector4[] dst)
        {
            _keyScratch.Clear();
            foreach (var k in _slots.Keys) _keyScratch.Add(k);
            _keyScratch.Sort((a, b) => a.x != b.x ? a.x.CompareTo(b.x) : (a.y != b.y ? a.y.CompareTo(b.y) : a.z.CompareTo(b.z)));
            int count = Math.Min(_keyScratch.Count, Math.Min(dst.Length, MaxBricks));
            for (int i = 0; i < count; i++)
            {
                var k = _keyScratch[i];
                dst[i] = new Vector4(k.x, k.y, k.z, _slots[k]);
            }
            for (int i = count; i < dst.Length; i++) dst[i] = new Vector4(0f, 0f, 0f, -1f);
            return count;
        }

        private void WritePackedSlot(int slot, VoxelGiBrick brick)
        {
            if (slot < 0 || slot >= MaxBricks) return;
            int col = slot % AtlasCols;
            int row = slot / AtlasCols;
            float giMask = brick != null && brick.StaticBounceExcluded ? 1f : 0f;
            for (int pz = 0; pz < BrickStride; pz++)
            for (int py = 0; py < BrickStride; py++)
            for (int px = 0; px < BrickStride; px++)
            {
                int tx = col * SliceWidth + py * BrickStride + px;
                int ty = row * SliceHeight + pz;
                int pi = ty * AtlasWidth + tx;
                if (brick == null)
                {
                    _packedPixels[pi] = Color.clear;
                    continue;
                }
                int idx = CellIndex(px, py, pz);
                int off = idx * 4;
                float r = Mathf.Max(0f, brick.ShR[off] * LpvCosC0) * giMask;
                float g = Mathf.Max(0f, brick.ShG[off] * LpvCosC0) * giMask;
                float b = Mathf.Max(0f, brick.ShB[off] * LpvCosC0) * giMask;
                float a = Mathf.Clamp01(brick.SkyVisibility[idx]) * Mathf.Clamp01(1f - brick.Opacity[idx]);
                _packedPixels[pi] = new Color(r, g, b, a);
            }
        }

        public void FlushPackedTexture()
        {
            if (_disposed || _packedTex == null) return;
            _packedTex.SetPixels(_packedPixels);
            _packedTex.Apply(false, false);
        }

        private static string NormalizeTier(string tier) =>
            tier == "balanced" || tier == "high" || tier == "ultra" ? tier : "high";

        private int Iterations => _tier == "balanced" ? 2 : (_tier == "ultra" ? 4 : 3);
        private int DirtyBudget => _tier == "balanced" ? 4 : (_tier == "ultra" ? 16 : 8);

        public static int CellIndex(int px, int py, int pz) =>
            (pz * BrickStride + px) * BrickStride + py;

        private static int BorderCellIndex(int axis, int c, int u, int v) =>
            axis == 0 ? CellIndex(c, u, v) : (axis == 1 ? CellIndex(u, c, v) : CellIndex(u, v, c));

        public static Vector3 BlendVolumeNormal(Vector3 faceN, Vector3 volN, float blend = 0.62f)
        {
            if (volN.magnitude <= 1e-5f)
                return faceN.magnitude > 1e-5f ? faceN.normalized : Vector3.up;
            var fn = faceN.normalized;
            var vn = volN.normalized;
            var b = Vector3.Lerp(fn, vn, Mathf.Clamp01(blend));
            return b.magnitude > 1e-5f ? b.normalized : fn;
        }

        public static Vector3 EvalCanopyDisp(Vector3 wp, float swayW, float time, float amp, float freq)
        {
            if (swayW <= 0f || amp <= 0f) return Vector3.zero;
            float t = time * freq;
            float p1 = wp.x * 0.29f + wp.z * 0.21f + wp.y * 0.14f;
            float p2 = wp.x * -0.17f + wp.z * 0.26f + wp.y * 0.09f;
            float gust = Mathf.Sin(t + p1) * (0.68f + 0.32f * Mathf.Sin(t * 0.43f + p2));
            float flutter = 0.22f * Mathf.Sin(t * 1.85f + Vector3.Dot(wp, new Vector3(0.71f, 0.53f, -0.61f)));
            float w = Mathf.Clamp(swayW, 0f, 0.75f) * amp;
            return new Vector3((0.82f * gust - 0.57f * flutter) * w, 0.12f * flutter * w, (0.57f * gust + 0.82f * flutter) * w);
        }

        public void SetTier(string nextTier) => _tier = NormalizeTier(nextTier);

        public int RegisterBrick(VoxelGiBrick brick)
        {
            if (_disposed || brick == null) return -1;
            var key = new Vector3Int(brick.Cx, brick.Cy, brick.Cz);
            if (!_slots.TryGetValue(key, out int slot))
            {
                if (_freeSlots.Count == 0) return -1;
                slot = _freeSlots.Pop();
                _slots[key] = slot;
            }
            if (_bricks.Count == 0 && brick.CellScaleM > 0f)
            {
                _cellScaleM = brick.CellScaleM;
                float span = BrickCore * brick.CellScaleM;
                _origin = new Vector3(
                    brick.BoundsMin.x - brick.Cx * span,
                    brick.BoundsMin.y - brick.Cy * span,
                    brick.BoundsMin.z - brick.Cz * span);
            }
            _bricks[key] = brick;
            if (brick.BakedSh) WritePackedSlot(slot, brick);
            else if (!_dirtyQueue.Contains(key)) _dirtyQueue.Add(key);
            return slot;
        }

        public bool EvictBrick(int cx, int cy, int cz)
        {
            var key = new Vector3Int(cx, cy, cz);
            if (!_bricks.TryGetValue(key, out var brick)) return false;
            brick.Valid = false;
            Array.Clear(brick.ShR, 0, brick.ShR.Length);
            Array.Clear(brick.ShG, 0, brick.ShG.Length);
            Array.Clear(brick.ShB, 0, brick.ShB.Length);
            Array.Clear(brick.Emissive, 0, brick.Emissive.Length);
            if (_slots.TryGetValue(key, out int slot))
            {
                WritePackedSlot(slot, null);
                _slots.Remove(key);
                _freeSlots.Push(slot);
            }
            _bricks.Remove(key);
            _dirtyQueue.Remove(key);
            for (int axis = 0; axis < BorderAxes.Length; axis++)
            {
                var d = BorderAxes[axis];
                ScrubNeighborHalo(key + d, axis, 0);
                ScrubNeighborHalo(key - d, axis, BrickStride - 1);
            }
            FlushPackedTexture();
            return true;
        }

        private void ScrubNeighborHalo(Vector3Int key, int axis, int coord)
        {
            if (!_bricks.TryGetValue(key, out var nb) || !nb.Valid) return;
            for (int u = 0; u < BrickStride; u++)
            {
                for (int v = 0; v < BrickStride; v++)
                {
                    int off = BorderCellIndex(axis, coord, u, v) * 4;
                    for (int c = 0; c < 4; c++)
                    {
                        nb.ShR[off + c] = 0f;
                        nb.ShG[off + c] = 0f;
                        nb.ShB[off + c] = 0f;
                    }
                }
            }
            if (_slots.TryGetValue(key, out int nbSlot)) WritePackedSlot(nbSlot, nb);
            if (!nb.BakedSh && !_dirtyQueue.Contains(key)) _dirtyQueue.Add(key);
        }

        private static float PassThrough(VoxelGiBrick b, int idx) =>
            Mathf.Clamp01(1f - b.Opacity[idx] * (1f - b.Transmittance[idx]));

        private static void AddShDir(float[] buf, int off, float energy, float dx, float dy, float dz)
        {
            buf[off] += energy * LpvShC0;
            buf[off + 1] += energy * LpvShC1 * dx;
            buf[off + 2] += energy * LpvShC1 * dy;
            buf[off + 3] += energy * LpvShC1 * dz;
        }

        private static float EvalFlux(float[] buf, int off, float dx, float dy, float dz)
        {
            float v = buf[off] * LpvShC0 + (buf[off + 1] * dx + buf[off + 2] * dy + buf[off + 3] * dz) * LpvShC1;
            return v > 0f ? v : 0f;
        }

        private void SolveBrick(VoxelGiBrick b, Vector3 sunDir, Color sunRgb, float emissiveScale)
        {
            Array.Clear(b.ShR, 0, b.ShR.Length);
            Array.Clear(b.ShG, 0, b.ShG.Length);
            Array.Clear(b.ShB, 0, b.ShB.Length);
            var s = sunDir.magnitude > 1e-5f ? sunDir.normalized : Vector3.up;
            for (int pz = 0; pz < BrickStride; pz++)
            for (int px = 0; px < BrickStride; px++)
            for (int py = 0; py < BrickStride; py++)
            {
                int idx = CellIndex(px, py, pz);
                int off = idx * 4;
                int off3 = idx * 3;
                float er = b.Emissive[off3] * emissiveScale;
                float eg = b.Emissive[off3 + 1] * emissiveScale;
                float eb = b.Emissive[off3 + 2] * emissiveScale;
                if (er > 0f || eg > 0f || eb > 0f)
                {
                    b.ShR[off] += er * LpvShC0;
                    b.ShG[off] += eg * LpvShC0;
                    b.ShB[off] += eb * LpvShC0;
                }
                if (PassThrough(b, idx) <= 0.01f || b.SkyVisibility[idx] <= 0f) continue;
                for (int d = 0; d < 6; d++)
                {
                    var dv = Dirs6[d];
                    int nx = px + dv.x, ny = py + dv.y, nz = pz + dv.z;
                    if (nx < 0 || nx >= BrickStride || ny < 0 || ny >= BrickStride || nz < 0 || nz >= BrickStride) continue;
                    int nIdx = CellIndex(nx, ny, nz);
                    if (PassThrough(b, nIdx) > 0.01f) continue;
                    float ndl = Mathf.Max(0f, -(dv.x * s.x + dv.y * s.y + dv.z * s.z));
                    if (ndl <= 0f) continue;
                    float k = ndl * b.SkyVisibility[idx] * LpvBounceReflect;
                    int no3 = nIdx * 3;
                    AddShDir(b.ShR, off, sunRgb.r * b.Albedo[no3] * k, -dv.x, -dv.y, -dv.z);
                    AddShDir(b.ShG, off, sunRgb.g * b.Albedo[no3 + 1] * k, -dv.x, -dv.y, -dv.z);
                    AddShDir(b.ShB, off, sunRgb.b * b.Albedo[no3 + 2] * k, -dv.x, -dv.y, -dv.z);
                }
            }
            int iters = Iterations;
            for (int it = 0; it < iters; it++)
            {
                Array.Copy(b.ShR, _tmpR, b.ShR.Length);
                Array.Copy(b.ShG, _tmpG, b.ShG.Length);
                Array.Copy(b.ShB, _tmpB, b.ShB.Length);
                for (int pz = 0; pz < BrickStride; pz++)
                for (int px = 0; px < BrickStride; px++)
                for (int py = 0; py < BrickStride; py++)
                {
                    int sIdx = CellIndex(px, py, pz);
                    int sOff = sIdx * 4;
                    for (int d = 0; d < 6; d++)
                    {
                        var dv = Dirs6[d];
                        int nx = px + dv.x, ny = py + dv.y, nz = pz + dv.z;
                        if (nx < 0 || nx >= BrickStride || ny < 0 || ny >= BrickStride || nz < 0 || nz >= BrickStride) continue;
                        float fr = EvalFlux(b.ShR, sOff, dv.x, dv.y, dv.z);
                        float fg = EvalFlux(b.ShG, sOff, dv.x, dv.y, dv.z);
                        float fb = EvalFlux(b.ShB, sOff, dv.x, dv.y, dv.z);
                        if (fr <= 1e-6f && fg <= 1e-6f && fb <= 1e-6f) continue;
                        int dIdx = CellIndex(nx, ny, nz);
                        float p = PassThrough(b, dIdx);
                        if (p <= 0.01f)
                        {
                            if (PassThrough(b, sIdx) > 0.01f)
                            {
                                int ao = dIdx * 3;
                                float wk = LpvBounceReflect * LpvDirectWeight;
                                AddShDir(_tmpR, sOff, fr * b.Albedo[ao] * wk, -dv.x, -dv.y, -dv.z);
                                AddShDir(_tmpG, sOff, fg * b.Albedo[ao + 1] * wk, -dv.x, -dv.y, -dv.z);
                                AddShDir(_tmpB, sOff, fb * b.Albedo[ao + 2] * wk, -dv.x, -dv.y, -dv.z);
                            }
                            continue;
                        }
                        int dOff = dIdx * 4;
                        float wd = LpvDirectWeight * p;
                        AddShDir(_tmpR, dOff, fr * wd, dv.x, dv.y, dv.z);
                        AddShDir(_tmpG, dOff, fg * wd, dv.x, dv.y, dv.z);
                        AddShDir(_tmpB, dOff, fb * wd, dv.x, dv.y, dv.z);
                        float ws = LpvSideWeight * p;
                        for (int sd = 0; sd < 6; sd++)
                        {
                            var sv = Dirs6[sd];
                            if (sv.x * dv.x + sv.y * dv.y + sv.z * dv.z != 0) continue;
                            AddShDir(_tmpR, dOff, fr * ws, sv.x, sv.y, sv.z);
                            AddShDir(_tmpG, dOff, fg * ws, sv.x, sv.y, sv.z);
                            AddShDir(_tmpB, dOff, fb * ws, sv.x, sv.y, sv.z);
                        }
                    }
                }
                Array.Copy(_tmpR, b.ShR, b.ShR.Length);
                Array.Copy(_tmpG, b.ShG, b.ShG.Length);
                Array.Copy(_tmpB, b.ShB, b.ShB.Length);
            }
        }

        private void ExchangeBorders()
        {
            int last = BrickHalo + BrickCore - 1;
            int maxC = BrickStride - 1;
            foreach (var kv in _bricks)
            {
                var b = kv.Value;
                if (!b.Valid) continue;
                for (int axis = 0; axis < BorderAxes.Length; axis++)
                {
                    if (!_bricks.TryGetValue(kv.Key + BorderAxes[axis], out var nb) || !nb.Valid) continue;
                    for (int u = 0; u < BrickStride; u++)
                    for (int v = 0; v < BrickStride; v++)
                        ExchangeCell(
                            b,
                            BorderCellIndex(axis, last, u, v) * 4,
                            BorderCellIndex(axis, maxC, u, v) * 4,
                            nb,
                            BorderCellIndex(axis, BrickHalo, u, v) * 4,
                            BorderCellIndex(axis, 0, u, v) * 4);
                }
            }
        }

        private static void ExchangeCell(VoxelGiBrick a, int aCore, int aHalo, VoxelGiBrick b, int bCore, int bHalo)
        {
            for (int c = 0; c < 4; c++)
            {
                float ar = a.ShR[aCore + c], br = b.ShR[bCore + c];
                float ag = a.ShG[aCore + c], bg = b.ShG[bCore + c];
                float ab = a.ShB[aCore + c], bb = b.ShB[bCore + c];
                a.ShR[aHalo + c] = br; b.ShR[bHalo + c] = ar; a.ShR[aCore + c] = b.ShR[bCore + c] = 0.5f * (ar + br);
                a.ShG[aHalo + c] = bg; b.ShG[bHalo + c] = ag; a.ShG[aCore + c] = b.ShG[bCore + c] = 0.5f * (ag + bg);
                a.ShB[aHalo + c] = bb; b.ShB[bHalo + c] = ab; a.ShB[aCore + c] = b.ShB[bCore + c] = 0.5f * (ab + bb);
            }
        }

        public int StepDirty(Vector3 sunDir, Color sunRgb, float emissiveScale = 1f)
        {
            int budget = DirtyBudget;
            int updated = 0;
            while (updated < budget && _dirtyQueue.Count > 0)
            {
                var key = _dirtyQueue[0];
                _dirtyQueue.RemoveAt(0);
                if (!_bricks.TryGetValue(key, out var brick) || !brick.Valid) continue;
                if (!brick.BakedSh) SolveBrick(brick, sunDir, sunRgb, emissiveScale);
                updated++;
            }
            if (updated > 0)
            {
                ExchangeBorders();
                foreach (var kv in _slots)
                    if (_bricks.TryGetValue(kv.Key, out var b) && b.Valid)
                        WritePackedSlot(kv.Value, b);
                FlushPackedTexture();
            }
            return updated;
        }

        public VoxelGiSample EvalIndirect(int cx, int cy, int cz, int px, int py, int pz, Vector3 normal, bool staticBounceApplied = false)
        {
            if (!_bricks.TryGetValue(new Vector3Int(cx, cy, cz), out var b) || !b.Valid)
                return VoxelGiSample.Neutral;
            if (staticBounceApplied && !b.StaticBounceExcluded)
                return new VoxelGiSample { SkyVisibility = b.SkyVisibility[CellIndex(px, py, pz)], Valid = true };
            int idx = CellIndex(px, py, pz);
            int off = idx * 4;
            var n = normal.magnitude > 1e-5f ? normal.normalized : Vector3.up;
            float Eval(float[] buf)
            {
                float v = buf[off] * LpvCosC0 + (buf[off + 1] * n.x + buf[off + 2] * n.y + buf[off + 3] * n.z) * LpvCosC1;
                return v > 0f ? v : 0f;
            }
            return new VoxelGiSample
            {
                R = Eval(b.ShR),
                G = Eval(b.ShG),
                B = Eval(b.ShB),
                SkyVisibility = b.SkyVisibility[idx],
                Valid = true
            };
        }

        public RenderTexture GetSlice(int index) => _shSlices[Mathf.Clamp(index, 0, _shSlices.Length - 1)];

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            for (int i = 0; i < _shSlices.Length; i++)
            {
                if (_shSlices[i] == null) continue;
                _shSlices[i].Release();
                UnityEngine.Object.Destroy(_shSlices[i]);
                _shSlices[i] = null;
            }
            if (_packedTex != null)
            {
                UnityEngine.Object.Destroy(_packedTex);
                _packedTex = null;
            }
            _bricks.Clear();
            _slots.Clear();
            _freeSlots.Clear();
            _dirtyQueue.Clear();
        }
    }
}
