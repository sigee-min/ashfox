using System;
using System.Collections.Generic;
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
        public readonly bool StaticBounceExcluded;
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
        {
            if (cellScaleM <= 0f || float.IsNaN(cellScaleM) || float.IsInfinity(cellScaleM))
                throw new ArgumentOutOfRangeException(nameof(cellScaleM), "Cell scale must be positive finite.");
            Cx = cx;
            Cy = cy;
            Cz = cz;
            CellScaleM = cellScaleM;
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
        public const int AtlasWidth = 800;
        public const int AtlasHeight = 80;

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

        private readonly Dictionary<Vector3Int, VoxelGiBrick> _bricks = new Dictionary<Vector3Int, VoxelGiBrick>();
        private readonly List<Vector3Int> _dirtyQueue = new List<Vector3Int>();
        private readonly RenderTexture[] _shSlices = new RenderTexture[6];
        private readonly float[] _tmpR = new float[CellCount * 4];
        private readonly float[] _tmpG = new float[CellCount * 4];
        private readonly float[] _tmpB = new float[CellCount * 4];
        private string _tier;
        private bool _disposed;

        public AshfoxVoxelGi(string initialTier = "high")
        {
            _tier = NormalizeTier(initialTier);
            for (int i = 0; i < _shSlices.Length; i++)
            {
                var rt = new RenderTexture(AtlasWidth, AtlasHeight, 0, RenderTextureFormat.ARGBHalf);
                rt.filterMode = FilterMode.Point;
                rt.wrapMode = TextureWrapMode.Clamp;
                rt.Create();
                _shSlices[i] = rt;
            }
        }

        private static string NormalizeTier(string tier) =>
            tier == "balanced" || tier == "high" || tier == "ultra" ? tier : "high";

        private int Iterations => _tier == "balanced" ? 2 : (_tier == "ultra" ? 4 : 3);
        private int DirtyBudget => _tier == "balanced" ? 4 : (_tier == "ultra" ? 16 : 8);

        public static int CellIndex(int px, int py, int pz) =>
            (pz * BrickStride + px) * BrickStride + py;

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

        public void RegisterBrick(VoxelGiBrick brick)
        {
            var key = new Vector3Int(brick.Cx, brick.Cy, brick.Cz);
            _bricks[key] = brick;
            if (!_dirtyQueue.Contains(key)) _dirtyQueue.Add(key);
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
            _bricks.Remove(key);
            _dirtyQueue.Remove(key);
            ScrubNeighborHalo(new Vector3Int(cx + 1, cy, cz), true, 0);
            ScrubNeighborHalo(new Vector3Int(cx - 1, cy, cz), true, BrickStride - 1);
            ScrubNeighborHalo(new Vector3Int(cx, cy, cz + 1), false, 0);
            ScrubNeighborHalo(new Vector3Int(cx, cy, cz - 1), false, BrickStride - 1);
            return true;
        }

        private void ScrubNeighborHalo(Vector3Int key, bool xAxis, int coord)
        {
            if (!_bricks.TryGetValue(key, out var nb) || !nb.Valid) return;
            for (int py = 0; py < BrickStride; py++)
            {
                for (int t = 0; t < BrickStride; t++)
                {
                    int off = (xAxis ? CellIndex(coord, py, t) : CellIndex(t, py, coord)) * 4;
                    for (int c = 0; c < 4; c++)
                    {
                        nb.ShR[off + c] = 0f;
                        nb.ShG[off + c] = 0f;
                        nb.ShB[off + c] = 0f;
                    }
                }
            }
            if (!_dirtyQueue.Contains(key)) _dirtyQueue.Add(key);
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
                if (_bricks.TryGetValue(kv.Key + new Vector3Int(1, 0, 0), out var nx) && nx.Valid)
                {
                    for (int py = 0; py < BrickStride; py++)
                    for (int pz = 0; pz < BrickStride; pz++)
                        BlendPlane(b, CellIndex(last, py, pz) * 4, CellIndex(maxC, py, pz) * 4, nx, CellIndex(BrickHalo, py, pz) * 4, CellIndex(0, py, pz) * 4);
                }
                if (_bricks.TryGetValue(kv.Key + new Vector3Int(0, 0, 1), out var nz) && nz.Valid)
                {
                    for (int py = 0; py < BrickStride; py++)
                    for (int px = 0; px < BrickStride; px++)
                        BlendPlane(b, CellIndex(px, py, last) * 4, CellIndex(px, py, maxC) * 4, nz, CellIndex(px, py, BrickHalo) * 4, CellIndex(px, py, 0) * 4);
                }
            }
        }

        private static void BlendPlane(VoxelGiBrick a, int aLo, int aHi, VoxelGiBrick b, int bLo, int bHi)
        {
            for (int c = 0; c < 4; c++)
            {
                float r = 0.5f * (a.ShR[aLo + c] + b.ShR[bLo + c]);
                float g = 0.5f * (a.ShG[aLo + c] + b.ShG[bLo + c]);
                float bl = 0.5f * (a.ShB[aLo + c] + b.ShB[bLo + c]);
                a.ShR[aLo + c] = r; b.ShR[bLo + c] = r; a.ShR[aHi + c] = r; b.ShR[bHi + c] = r;
                a.ShG[aLo + c] = g; b.ShG[bLo + c] = g; a.ShG[aHi + c] = g; b.ShG[bHi + c] = g;
                a.ShB[aLo + c] = bl; b.ShB[bLo + c] = bl; a.ShB[aHi + c] = bl; b.ShB[bHi + c] = bl;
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
                SolveBrick(brick, sunDir, sunRgb, emissiveScale);
                updated++;
            }
            if (updated > 0) ExchangeBorders();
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
            _bricks.Clear();
            _dirtyQueue.Clear();
        }
    }
}
