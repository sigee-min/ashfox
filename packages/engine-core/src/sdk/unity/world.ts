/**
 * Unity C# runtime SDK world support (`LoadWorldFromJson`, `AshfoxWorldHandle`):
 * chunk streaming registration/unloading, time-of-day & weather state, navGraph
 * pathfinding + `.nav.bin` sampling, encounter zone rolling, and deterministic disposal.
 * Queries take and return Unity-space positions; `.world.json` stays in glTF space and
 * every read crosses `AshfoxGltfSpace`.
 */
import { DEFAULT_ASHFOX_SETTINGS } from '../../settings';
import { ENCOUNTER_SEED_MIX, ENCOUNTER_XORSHIFT } from '../encounterRoll';
import { CS_WORLD_ATMO_FIELDS, CS_WORLD_ATMO_METHODS } from './worldAtmo';
import { CS_WORLD_WATER_PLANAR_FIELDS, CS_WORLD_WATER_PLANAR_METHODS } from './worldWaterPlanar';

const [XA, XB, XC] = ENCOUNTER_XORSHIFT;

export const CS_WORLD_FOLIAGE_MASK_SHADER = `Shader "Ashfox/WorldFoliageMask"
{
    Properties
    {
        _MainTex ("Albedo (RGB) Alpha (A)", 2D) = "white" {}
        _Color ("Tint", Color) = (1,1,1,1)
        _Cutoff ("Alpha Cutoff", Range(0, 1)) = 0.5
        _FloraTime ("Flora Time", Float) = 0
        _FloraAmp ("Flora Amp", Float) = 0.14
        _FloraFreq ("Flora Freq", Float) = 1.6
    }
    SubShader
    {
        Tags { "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull Off
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"

            sampler2D _MainTex;
            float4 _MainTex_ST;
            fixed4 _Color;
            float _Cutoff;
            float _FloraTime;
            float _FloraAmp;
            float _FloraFreq;

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                fixed4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv : TEXCOORD0;
                fixed4 color : COLOR;
                float3 vNorm : TEXCOORD1;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 transformed = v.vertex.xyz;
                float tSway = v.uv1.y;
                if (tSway > 0.0)
                {
                    float hPacked = floor(v.uv1.x);
                    float phase01 = v.uv1.x - hPacked;
                    float bladeH = max(0.15, hPacked * 0.015625);
                    float4x4 floraM = UNITY_MATRIX_M;
                    float instPhase = frac(floraM._m03 * 0.11 + floraM._m23 * 0.08);
                    float rootPhase = frac(phase01 + instPhase) * 6.2831853;
                    float tWind = _FloraTime * _FloraFreq;
                    float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
                    float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
                    float bendW = tSway * tSway;
                    float yArm = bladeH * tSway;
                    float2 rawDisp = (float2(0.82, 0.57) * gust + float2(-0.57, 0.82) * flutter) * (_FloraAmp * bladeH * bendW);
                    float maxHoriz = 0.34 * yArm;
                    float rawLen = length(rawDisp);
                    float2 dispXZ = rawDisp * (maxHoriz / (maxHoriz + rawLen));
                    float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm - dot(dispXZ, dispXZ)));
                    float3 worldDisp = float3(dispXZ.x, dyWorld, dispXZ.y);
                    float3 c0 = float3(floraM._m00, floraM._m10, floraM._m20);
                    float3 c1 = float3(floraM._m01, floraM._m11, floraM._m21);
                    float3 c2 = float3(floraM._m02, floraM._m12, floraM._m22);
                    transformed += float3(
                        dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
                        dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
                        dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
                    );
                }
                o.pos = UnityObjectToClipPos(float4(transformed, 1.0));
                o.uv = TRANSFORM_TEX(v.uv, _MainTex);
                o.color = v.color * _Color;
                o.vNorm = normalize(mul((float3x3)UNITY_MATRIX_IT_MV, v.normal));
                return o;
            }

            fixed4 frag(v2f i) : SV_Target
            {
                fixed4 col = tex2D(_MainTex, i.uv) * i.color;
                clip(col.a - _Cutoff);
                return col;
            }
            ENDHLSL
        }
    }
}`;

export const CS_WORLD_TYPES: readonly string[] = [
  '    [Serializable] public sealed class AshfoxWorldTimeStage { public string stage = "golden_hour"; public float sunElevationDeg; public float sunAzimuthDeg; public string skyColor = ""; public string horizonColor = ""; public string fogColor = ""; public float fogDensity; public float[] ambientRgb = Array.Empty<float>(); }',
  '    [Serializable] public sealed class AshfoxWorldWeatherPreset { public string preset = "clear"; public string[] climates = Array.Empty<string>(); public float fogMultiplier = 1f; public float windSpeed; public float precipIntensity; }',
  '    [Serializable] public sealed class AshfoxWorldNightLight { public string id = ""; public string sourceKind = ""; public float[] position = Array.Empty<float>(); public string color = ""; public float radius = 10f; public float intensity = 1f; }',
  '    [Serializable] public sealed class AshfoxWorldState { public string defaultStage = ""; public AshfoxWorldTimeStage[] timeStages = Array.Empty<AshfoxWorldTimeStage>(); public AshfoxWorldWeatherPreset[] weatherPresets = Array.Empty<AshfoxWorldWeatherPreset>(); public AshfoxWorldNightLight[] nightLights = Array.Empty<AshfoxWorldNightLight>(); }',
  '    [Serializable] public sealed class AshfoxWorldBoxCollider { public float[] min = Array.Empty<float>(); public float[] max = Array.Empty<float>(); public string kind = ""; }',
  '    [Serializable] public sealed class AshfoxWorldHeightBinFormat { public string layout = "column_top_u16"; public int samplesPerAxis; public float spacing = 1f; public float decodeMin; public float decodeMax; }',
  '    [Serializable] public sealed class AshfoxWorldChunkMeta { public int cx; public int cz; public float[] boundsMin = Array.Empty<float>(); public float[] boundsMax = Array.Empty<float>(); public float heightMin; public float heightMax; public int navRes; public string[] zoneIds = Array.Empty<string>(); public int landmarkCount; public AshfoxWorldBoxCollider[] boxColliders = Array.Empty<AshfoxWorldBoxCollider>(); }',
  '    [Serializable] public sealed class AshfoxWorldNavNode { public string id = ""; public string kind = ""; public float[] position = Array.Empty<float>(); }',
  '    [Serializable] public sealed class AshfoxWorldNavEdge { public string from = ""; public string to = ""; public float cost; public string kind = ""; }',
  '    [Serializable] public sealed class AshfoxWorldNavGraph { public AshfoxWorldNavNode[] nodes = Array.Empty<AshfoxWorldNavNode>(); public AshfoxWorldNavEdge[] edges = Array.Empty<AshfoxWorldNavEdge>(); }',
  '    [Serializable] public sealed class AshfoxWorldZoneBounds { public float minX; public float minZ; public float maxX; public float maxZ; }',
  '    [Serializable] public sealed class AshfoxWorldEncounterEntry { public string model = ""; public double weight = 1.0; public int countMin = 1; public int countMax = 1; public string time = "any"; public int crowd; }',
  '    [Serializable] public sealed class AshfoxWorldEncounterSpec { public float cooldown = 30f; public int maxActive = 4; public AshfoxWorldEncounterEntry[] entries = Array.Empty<AshfoxWorldEncounterEntry>(); }',
  '    [Serializable] public sealed class AshfoxWorldZone { public string name = ""; public string kind = ""; public AshfoxWorldZoneBounds bounds = new AshfoxWorldZoneBounds(); public float danger; public AshfoxWorldEncounterSpec encounter; [NonSerialized] public readonly List<Vector3> spawnPoints = new List<Vector3>(); }',
  '    [Serializable] public sealed class AshfoxWorldPlayableBounds { public float[] min = Array.Empty<float>(); public float[] max = Array.Empty<float>(); }',
  '    [Serializable] public sealed class AshfoxWorldCameraSpawn { public float[] position = Array.Empty<float>(); public float[] target = Array.Empty<float>(); public float fovDeg = 46f; public float minDistance = 6f; public float maxDistance = 300f; }',
  '    [Serializable] public sealed class AshfoxWorldManifest',
  '    {',
  '        public int schemaVersion = 2; public string id = ""; public bool streaming; public float size; public float chunkSize; public int chunksPerAxis;',
  '        public AshfoxWorldPlayableBounds playableBounds = new AshfoxWorldPlayableBounds(); public AshfoxWorldCameraSpawn cameraSpawn = new AshfoxWorldCameraSpawn();',
  '        public float heightMin; public float heightMax; public string horizonFile = "world_horizon.glb"; public string canopyFile = ""; public AshfoxWorldHeightBinFormat heightBin = new AshfoxWorldHeightBinFormat();',
  '        public AshfoxWorldState worldState = new AshfoxWorldState(); public AshfoxWorldNavGraph navGraph = new AshfoxWorldNavGraph();',
  '        public AshfoxWorldZone[] zones = Array.Empty<AshfoxWorldZone>(); public AshfoxWorldChunkMeta[] chunks = Array.Empty<AshfoxWorldChunkMeta>();',
  '    }',
  '    public sealed class AshfoxWorldPathResult { public bool found; public float totalCost; public readonly List<string> nodeIds = new List<string>(); public readonly List<Vector3> waypoints = new List<Vector3>(); }',
  '    public sealed class AshfoxWorldEncounterRoll { public string model = ""; public int count; public Vector3 position; }',
  '    public sealed class AshfoxWorldHandle : IDisposable',
  '    {',
  '        private readonly Dictionary<(int, int), (GameObject go, byte[] nav, byte[] height, TerrainData td)> _chunks = new Dictionary<(int, int), (GameObject, byte[], byte[], TerrainData)>();',
  '        private readonly Action _onDispose; private bool _disposed; private Material _waterMaterial; private float _waterTime;',
  '        private float _floraTime;',
  '        private readonly MaterialPropertyBlock _floraPropBlock = new MaterialPropertyBlock();',
  ...CS_WORLD_ATMO_FIELDS,
  ...CS_WORLD_WATER_PLANAR_FIELDS,
  '        public AshfoxWorldManifest Manifest { get; }',
  '        public string BaseDir { get; }',
  '        public string ActiveTimeStage { get; private set; }',
  '        public string ActiveWeather { get; private set; }',
  '        public GameObject Root { get; }',
  '        internal AshfoxWorldHandle(AshfoxWorldManifest manifest, string baseDir, Transform parent, Action onDispose)',
  '        {',
  '            Manifest = manifest; BaseDir = baseDir ?? ""; _onDispose = onDispose;',
  '            ActiveTimeStage = manifest.worldState?.defaultStage ?? "";',
  '            ActiveWeather = manifest.worldState?.weatherPresets != null && manifest.worldState.weatherPresets.Length > 0 ? manifest.worldState.weatherPresets[0].preset : "clear";',
  '            Root = new GameObject("world_" + manifest.id); Root.transform.SetParent(parent, false);',
  '        }',
  '        private static float SampleHeight01(byte[] heightBin, int n, float fx, float fz)',
  '        {',
  '            int x0 = Mathf.Clamp(Mathf.FloorToInt(fx), 0, n - 1);',
  '            int z0 = Mathf.Clamp(Mathf.FloorToInt(fz), 0, n - 1);',
  '            int x1 = Mathf.Min(n - 1, x0 + 1);',
  '            int z1 = Mathf.Min(n - 1, z0 + 1);',
  '            float tx = Mathf.Clamp01(fx - x0);',
  '            float tz = Mathf.Clamp01(fz - z0);',
  '            float Read(int x, int z) { int o = (z * n + x) * 2; return ((ushort)(heightBin[o] | (heightBin[o + 1] << 8))) / 65535f; }',
  '            float a = Mathf.Lerp(Read(x0, z0), Read(x1, z0), tx);',
  '            float b = Mathf.Lerp(Read(x0, z1), Read(x1, z1), tx);',
  '            return Mathf.Lerp(a, b, tz);',
  '        }',
  '        private TerrainData AttachChunkColliders(int cx, int cz, GameObject chunkGo, byte[] heightBin)',
  '        {',
  '            if (chunkGo == null) return null;',
  '            AshfoxWorldChunkMeta meta = null;',
  '            if (Manifest.chunks != null) foreach (var cm in Manifest.chunks) if (cm.cx == cx && cm.cz == cz) { meta = cm; break; }',
  '            if (meta == null) return null;',
  '            var host = new GameObject("AshfoxColliders"); host.transform.SetParent(chunkGo.transform, false);',
  '            if (meta.boxColliders != null)',
  '            {',
  '                foreach (var b in meta.boxColliders)',
  '                {',
  '                    if (b?.min == null || b.max == null || b.min.Length < 3 || b.max.Length < 3) continue;',
  '                    var ux0 = AshfoxGltfSpace.ToUnityX(b.max[0]); var ux1 = AshfoxGltfSpace.ToUnityX(b.min[0]);',
  '                    var bc = host.AddComponent<BoxCollider>();',
  '                    bc.center = new Vector3((ux0 + ux1) * 0.5f, (b.min[1] + b.max[1]) * 0.5f, (b.min[2] + b.max[2]) * 0.5f);',
  '                    bc.size = new Vector3(Mathf.Abs(ux1 - ux0), Mathf.Abs(b.max[1] - b.min[1]), Mathf.Abs(b.max[2] - b.min[2]));',
  '                }',
  '            }',
  '            var fmt = Manifest.heightBin;',
  '            int n = fmt != null ? fmt.samplesPerAxis : 0;',
  '            if (n <= 1 || heightBin == null || heightBin.Length < n * n * 2) return null;',
  '            int res = Mathf.NextPowerOfTwo(n) + 1;',
  '            float spanY = Mathf.Max(0.01f, fmt.decodeMax - fmt.decodeMin);',
  '            var td = new TerrainData { heightmapResolution = res, size = new Vector3(Manifest.chunkSize, spanY, Manifest.chunkSize) };',
  '            var heights = new float[res, res];',
  '            for (int gz = 0; gz < res; gz++)',
  '            {',
  '                float fz = Mathf.Clamp((gz / (float)(res - 1)) * n - 0.5f, 0f, n - 1);',
  '                for (int gx = 0; gx < res; gx++)',
  '                {',
  '                    float fx = Mathf.Clamp((1f - gx / (float)(res - 1)) * n - 0.5f, 0f, n - 1);',
  '                    heights[gz, gx] = SampleHeight01(heightBin, n, fx, fz);',
  '                }',
  '            }',
  '            td.SetHeights(0, 0, heights);',
  '            float half = Manifest.size * 0.5f;',
  '            float ox = AshfoxGltfSpace.ToUnityX(-half + (cx + 1) * Manifest.chunkSize);',
  '            float oz = -half + cz * Manifest.chunkSize;',
  '            var hfGo = new GameObject("HeightfieldCollider"); hfGo.transform.SetParent(host.transform, false);',
  '            hfGo.transform.localPosition = new Vector3(ox, fmt.decodeMin, oz);',
  '            hfGo.AddComponent<TerrainCollider>().terrainData = td;',
  '            return td;',
  '        }',
  '        public void RegisterChunk(int cx, int cz, GameObject chunkGo, byte[] navBin = null, byte[] heightBin = null)',
  '        {',
  '            if (_disposed) { if (chunkGo != null) UnityEngine.Object.Destroy(chunkGo); return; }',
  '            UnloadChunk(cx, cz);',
  '            TerrainData td = null;',
  '            if (chunkGo != null) { chunkGo.transform.SetParent(Root.transform, false); if (_waterMaterial != null) ApplyWaterMaterial(chunkGo, _waterMaterial); BindFloraRenderers(chunkGo); td = AttachChunkColliders(cx, cz, chunkGo, heightBin); }',
  '            _chunks[(cx, cz)] = (chunkGo, navBin, heightBin, td);',
  '        }',
  '        private static bool IsWaterRenderer(Renderer r) => r != null && (r.gameObject.name.EndsWith("_water", StringComparison.Ordinal) || (r.sharedMaterial != null && r.sharedMaterial.name.StartsWith("world_water", StringComparison.Ordinal)));',
  '        private static void ApplyWaterMaterial(GameObject scope, Material mat)',
  '        {',
  '            if (scope == null || mat == null) return;',
  '            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) if (IsWaterRenderer(r)) r.sharedMaterial = mat;',
  '        }',
  '        public void SetWaterMaterial(Material mat) { _waterMaterial = mat; ApplyWaterMaterial(Root, mat); }',
  `        public void UpdateWater(float dt, float speed = ${Number((0.08 * DEFAULT_ASHFOX_SETTINGS.water.flowSpeed).toFixed(4))}f)`,
  '        {',
  '            if (_disposed || dt <= 0f) return;',
  '            _waterTime += dt;',
  '            float shift = Mathf.Repeat(_waterTime * speed, 1f);',
  '            var off = new Vector2(0f, shift);',
  '            Shader.SetGlobalFloat("_AshfoxWaterTime", _waterTime);',
  '            if (_waterMaterial != null) { _waterMaterial.mainTextureOffset = off; if (_waterMaterial.HasProperty("_BumpMap")) _waterMaterial.SetTextureOffset("_BumpMap", off); return; }',
  '            var seen = new HashSet<Material>();',
  '            foreach (var r in Root.GetComponentsInChildren<Renderer>(true)) {',
  '                if (!IsWaterRenderer(r) || r.material == null || !seen.Add(r.material)) continue;',
  '                r.material.mainTextureOffset = off;',
  '                if (r.material.HasProperty("_BumpMap")) r.material.SetTextureOffset("_BumpMap", off);',
  '            }',
  '        }',
  '        private static bool IsFloraRenderer(Renderer r) => r != null && (r.gameObject.name.EndsWith("_flora", StringComparison.Ordinal) || (r.sharedMaterial != null && (r.sharedMaterial.name.StartsWith("world_flora_mask", StringComparison.Ordinal) || r.sharedMaterial.name.StartsWith("world_foliage_mask", StringComparison.Ordinal))));',
  '        private static void BindFloraRenderers(GameObject scope)',
  '        {',
  '            if (scope == null) return;',
  '            var foliageSh = Shader.Find("Ashfox/WorldFoliageMask");',
  '            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) {',
  '                bool isGround = r.gameObject.name.EndsWith("_flora", StringComparison.Ordinal) || (r.sharedMaterial != null && r.sharedMaterial.name.StartsWith("world_flora_mask", StringComparison.Ordinal));',
  '                bool isProp = r.gameObject.name.StartsWith("scatter_", StringComparison.Ordinal) || r.gameObject.name.StartsWith("inst_", StringComparison.Ordinal) || r.gameObject.name.StartsWith("village_", StringComparison.Ordinal);',
  '                var mf = r.GetComponent<MeshFilter>();',
  '                bool isMicro = isProp && ((mf != null && mf.sharedMesh != null ? mf.sharedMesh.bounds.extents.magnitude : r.bounds.extents.magnitude) < AshfoxReflMicroPropRadiusM);',
  '                if (isGround || isMicro) r.gameObject.layer = AshfoxReflDetailLayer;',
  '                if (!IsFloraRenderer(r)) continue;',
  '                if (isGround) r.shadowCastingMode = UnityEngine.Rendering.ShadowCastingMode.Off;',
  '                r.receiveShadows = true;',
  '                if (foliageSh != null && r.sharedMaterial != null && r.sharedMaterial.shader != foliageSh) {',
  '                    var src = r.sharedMaterial; var dst = new Material(foliageSh) { name = src.name };',
  '                    if (src.HasProperty("_BaseMap")) dst.SetTexture("_MainTex", src.GetTexture("_BaseMap")); else if (src.HasProperty("_MainTex")) dst.SetTexture("_MainTex", src.GetTexture("_MainTex"));',
  '                    if (src.HasProperty("_BaseColor")) dst.SetColor("_Color", src.GetColor("_BaseColor")); else if (src.HasProperty("_Color")) dst.SetColor("_Color", src.GetColor("_Color"));',
  '                    if (src.HasProperty("_Cutoff")) dst.SetFloat("_Cutoff", src.GetFloat("_Cutoff"));',
  '                    dst.SetFloat("_FloraAmp", isGround ? 0.14f : 0.10f);',
  '                    dst.SetFloat("_FloraFreq", isGround ? 1.6f : 1.15f);',
  '                    r.sharedMaterial = dst;',
  '                }',
  '            }',
  '        }',
  '        public void UpdateFlora(float dt)',
  '        {',
  '            if (_disposed || dt <= 0f) return;',
  '            _floraTime += dt;',
  '            Shader.SetGlobalFloat("_AshfoxFloraTime", _floraTime);',
  '            if (Root == null) return;',
  '            foreach (var r in Root.GetComponentsInChildren<Renderer>(true)) {',
  '                if (!IsFloraRenderer(r)) continue;',
  '                r.GetPropertyBlock(_floraPropBlock);',
  '                _floraPropBlock.SetFloat("_FloraTime", _floraTime);',
  '                r.SetPropertyBlock(_floraPropBlock);',
  '            }',
  '        }',
  '        public bool UnloadChunk(int cx, int cz)',
  '        {',
  '            if (!_chunks.TryGetValue((cx, cz), out var entry)) return false;',
  '            _chunks.Remove((cx, cz)); if (entry.td != null) UnityEngine.Object.Destroy(entry.td); if (entry.go != null) UnityEngine.Object.Destroy(entry.go); return true;',
  '        }',
  '        public List<AshfoxWorldChunkMeta> ChunksInRadius(Vector3 pos, float viewRadius = 160f)',
  '        {',
  '            var list = new List<AshfoxWorldChunkMeta>(); float rSq = viewRadius * viewRadius; float gx = AshfoxGltfSpace.ToGltfX(pos.x);',
  '            if (Manifest.chunks == null) return list;',
  '            foreach (var c in Manifest.chunks) {',
  '                if (c.boundsMin == null || c.boundsMax == null || c.boundsMin.Length < 3 || c.boundsMax.Length < 3) continue;',
  '                float dx = Mathf.Max(c.boundsMin[0] - gx, 0f, gx - c.boundsMax[0]);',
  '                float dz = Mathf.Max(c.boundsMin[2] - pos.z, 0f, pos.z - c.boundsMax[2]);',
  '                if (dx * dx + dz * dz <= rSq) list.Add(c);',
  '            }',
  '            return list;',
  '        }',
  '        public AshfoxWorldTimeStage SetTimeStage(string stage)',
  '        {',
  '            if (Manifest.worldState?.timeStages == null) return null;',
  '            foreach (var s in Manifest.worldState.timeStages) if (s.stage == stage) { ActiveTimeStage = stage; ApplyAtmosphereStage(); return s; }',
  '            return null;',
  '        }',
  '        public AshfoxWorldWeatherPreset SetWeather(string preset)',
  '        {',
  '            if (Manifest.worldState?.weatherPresets == null) return null;',
  '            foreach (var w in Manifest.worldState.weatherPresets) if (w.preset == preset) { ActiveWeather = preset; ApplyAtmosphereStage(); return w; }',
  '            return null;',
  '        }',
  ...CS_WORLD_ATMO_METHODS,
  ...CS_WORLD_WATER_PLANAR_METHODS,
  '        public AshfoxWorldNightLight[] GetActiveNightLights() => ActiveTimeStage == "night" ? (Manifest.worldState?.nightLights ?? Array.Empty<AshfoxWorldNightLight>()) : Array.Empty<AshfoxWorldNightLight>();',
  '        public bool? IsWalkableAt(float wx, float wz)',
  '        {',
  '            wx = AshfoxGltfSpace.ToGltfX(wx);',
  '            float half = Manifest.size * 0.5f; int cx = Mathf.FloorToInt((wx + half) / Manifest.chunkSize); int cz = Mathf.FloorToInt((wz + half) / Manifest.chunkSize);',
  '            if (!_chunks.TryGetValue((cx, cz), out var entry) || entry.nav == null) return null;',
  '            int navRes = 0; foreach (var cm in Manifest.chunks) if (cm.cx == cx && cm.cz == cz) { navRes = cm.navRes; break; }',
  '            if (navRes <= 0) return null;',
  '            float ox = -half + cx * Manifest.chunkSize; float oz = -half + cz * Manifest.chunkSize;',
  '            int gx = Mathf.Clamp(Mathf.FloorToInt(((wx - ox) / Manifest.chunkSize) * navRes), 0, navRes - 1);',
  '            int gz = Mathf.Clamp(Mathf.FloorToInt(((wz - oz) / Manifest.chunkSize) * navRes), 0, navRes - 1);',
  '            int bit = gz * navRes + gx; return ((entry.nav[bit >> 3] >> (bit & 7)) & 1) == 1;',
  '        }',
  '        public AshfoxWorldPathResult FindPath(Vector2 fromXz, Vector2 toXz)',
  '        {',
  '            var res = new AshfoxWorldPathResult(); var nodes = Manifest.navGraph?.nodes; var edges = Manifest.navGraph?.edges;',
  '            if (nodes == null || nodes.Length == 0) return res;',
  '            AshfoxWorldNavNode start = nodes[0], goal = nodes[0]; float sd = float.MaxValue, gd = float.MaxValue;',
  '            foreach (var n in nodes) {',
  '                float d0 = Vector2.Distance(new Vector2(AshfoxGltfSpace.ToUnityX(n.position[0]), n.position[2]), fromXz); if (d0 < sd) { sd = d0; start = n; }',
  '                float d1 = Vector2.Distance(new Vector2(AshfoxGltfSpace.ToUnityX(n.position[0]), n.position[2]), toXz); if (d1 < gd) { gd = d1; goal = n; }',
  '            }',
  '            var byId = new Dictionary<string, AshfoxWorldNavNode>(); var adj = new Dictionary<string, List<(string to, float cost)>>();',
  '            foreach (var n in nodes) { byId[n.id] = n; adj[n.id] = new List<(string, float)>(); }',
  '            if (edges != null) foreach (var e in edges) { adj[e.from].Add((e.to, e.cost)); adj[e.to].Add((e.from, e.cost)); }',
  '            var dist = new Dictionary<string, float> { [start.id] = 0f }; var prev = new Dictionary<string, string>(); var open = new HashSet<string> { start.id };',
  '            while (open.Count > 0) {',
  '                string cur = null; float best = float.MaxValue; foreach (var id in open) { if (dist[id] < best) { best = dist[id]; cur = id; } }',
  '                open.Remove(cur); if (cur == goal.id) break;',
  '                foreach (var e in adj[cur]) { float nd = best + e.cost; if (!dist.ContainsKey(e.to) || nd < dist[e.to]) { dist[e.to] = nd; prev[e.to] = cur; open.Add(e.to); } }',
  '            }',
  '            if (!dist.TryGetValue(goal.id, out float total)) return res;',
  '            res.found = true; res.totalCost = total;',
  '            for (string s = goal.id; s != null; s = prev.TryGetValue(s, out var p) ? p : null) res.nodeIds.Add(s);',
  '            res.nodeIds.Reverse(); foreach (var id in res.nodeIds) { res.waypoints.Add(AshfoxGltfSpace.ToUnity(byId[id].position)); }',
  '            return res;',
  '        }',
  '        public List<AshfoxWorldZone> ZonesAt(float wx, float wz)',
  '        {',
  '            var hits = new List<AshfoxWorldZone>();',
  '            wx = AshfoxGltfSpace.ToGltfX(wx);',
  '            if (Manifest.zones != null) foreach (var z in Manifest.zones) if (wx >= z.bounds.minX && wx <= z.bounds.maxX && wz >= z.bounds.minZ && wz <= z.bounds.maxZ) hits.Add(z);',
  '            return hits;',
  '        }',
  `        private static uint EncounterNext(uint s) { s ^= s << ${XA}; s ^= s >> ${XB}; s ^= s << ${XC}; return s; }`,
  '        public AshfoxWorldEncounterRoll RollEncounter(string zoneName, int seed, string timeOfDay = "any")',
  '        {',
  '            AshfoxWorldZone zone = null; if (Manifest.zones != null) foreach (var z in Manifest.zones) if (z.name == zoneName) { zone = z; break; }',
  '            if (zone?.encounter?.entries == null || zone.spawnPoints.Count == 0) return null;',
  '            var pool = new List<AshfoxWorldEncounterEntry>(); foreach (var e in zone.encounter.entries) if (timeOfDay == "any" || e.time == "any" || e.time == timeOfDay) pool.Add(e);',
  '            if (pool.Count == 0) return null;',
  `            uint s = unchecked((uint)seed ^ ${ENCOUNTER_SEED_MIX}u); if (s == 0u) s = ${ENCOUNTER_SEED_MIX}u;`,
  '            double total = 0.0; foreach (var e in pool) total += e.weight;',
  '            s = EncounterNext(s); double pick = (s / 4294967296.0) * total; AshfoxWorldEncounterEntry chosen = pool[pool.Count - 1];',
  '            foreach (var e in pool) { if (pick < e.weight) { chosen = e; break; } pick -= e.weight; }',
  '            int span = Math.Max(0, chosen.countMax - chosen.countMin);',
  '            s = EncounterNext(s); int raw = chosen.countMin + (int)Math.Floor((s / 4294967296.0) * (span + 1));',
  '            int desired = chosen.crowd > 0 ? chosen.crowd : raw;',
  '            int maxAct = zone.encounter.maxActive;',
  '            int count = Math.Max(1, maxAct > 0 ? Math.Min(maxAct, desired) : desired);',
  '            s = EncounterNext(s); var pos = zone.spawnPoints[(int)Math.Floor((s / 4294967296.0) * zone.spawnPoints.Count)];',
  '            return new AshfoxWorldEncounterRoll { model = chosen.model, count = count, position = pos };',
  '        }',
  '        public void Dispose()',
  '        {',
  '            if (_disposed) return; _disposed = true;',
  '            DisposePlanarWater();',
  '            _waterMaterial = null; _sunLight = null; _skyboxMat = null;',
  '            foreach (var kv in _chunks) { if (kv.Value.td != null) UnityEngine.Object.Destroy(kv.Value.td); if (kv.Value.go != null) UnityEngine.Object.Destroy(kv.Value.go); }',
  '            _chunks.Clear(); if (Root != null) UnityEngine.Object.Destroy(Root); _onDispose?.Invoke();',
  '        }',
  '    }',
];

export const CS_WORLD_FIELDS: readonly string[] = [
  '        private readonly List<AshfoxWorldHandle> _worlds = new List<AshfoxWorldHandle>();',
];

export const CS_WORLD_METHODS: readonly string[] = [
  '        private static void IndexWorldSpawnPoints(string json, AshfoxWorldManifest manifest)',
  '        {',
  '            if (string.IsNullOrEmpty(json) || manifest?.zones == null) return;',
  '            int zonesIdx = json.IndexOf("\\"zones\\":[", StringComparison.Ordinal); if (zonesIdx < 0) return;',
  '            foreach (var z in manifest.zones) {',
  '                z.spawnPoints.Clear();',
  '                int nIdx = json.IndexOf("\\"name\\":\\"" + z.name + "\\"", zonesIdx, StringComparison.Ordinal); if (nIdx < 0) continue;',
  '                int spIdx = json.IndexOf("\\"spawnPoints\\":[", nIdx, StringComparison.Ordinal); if (spIdx < 0) continue;',
  '                int arrStart = spIdx + 14; int depth = 0; int end = arrStart;',
  "                for (; end < json.Length; end++) { char c = json[end]; if (c == '[') depth++; else if (c == ']' && --depth == 0) break; }",
  '                string block = json.Substring(arrStart + 1, Math.Max(0, end - arrStart - 1));',
  '                int p = 0;',
  '                while (p < block.Length) {',
  "                    int s = block.IndexOf('[', p); int e = s >= 0 ? block.IndexOf(']', s + 1) : -1; if (e < 0) break;",
  "                    string[] parts = block.Substring(s + 1, e - s - 1).Split(',');",
  '                    if (parts.Length >= 3 && float.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out float x) && float.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out float y) && float.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out float zz)) z.spawnPoints.Add(AshfoxGltfSpace.ToUnity(new Vector3(x, y, zz)));',
  '                    p = e + 1;',
  '                }',
  '            }',
  '        }',
  '        public AshfoxWorldHandle LoadWorldFromJson(string worldJson, string baseDir = "")',
  '        {',
  '            if (_disposed) return null;',
  '            var manifest = JsonUtility.FromJson<AshfoxWorldManifest>(worldJson);',
  '            if (manifest == null) return null;',
  '            IndexWorldSpawnPoints(worldJson, manifest);',
  '            AshfoxWorldHandle handle = null;',
  '            handle = new AshfoxWorldHandle(manifest, baseDir, transform, () => _worlds.Remove(handle));',
  '            _worlds.Add(handle);',
  '            return handle;',
  '        }',
  '',
  '        public AshfoxWorldHandle LoadWorldFromStreamingAssets(string relativePath)',
  '        {',
  '            string full = Path.Combine(Application.streamingAssetsPath, relativePath);',
  '            return LoadWorldFromJson(File.ReadAllText(full), Path.GetDirectoryName(full));',
  '        }',
  '        public void DisposeWorlds() { for (int i = _worlds.Count - 1; i >= 0; i--) _worlds[i].Dispose(); _worlds.Clear(); }',
];
