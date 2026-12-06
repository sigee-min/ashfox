import { ASHFOX_REFL_DETAIL_LAYER, WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;
const UW_TINT_RGB = T.underwaterTint.map(f).join('f, ') + 'f';

/**
 * Unity HLSL shader (`Ashfox/WorldTerrainPom`) implementing distance-faded Parallax
 * Occlusion Mapping (`0-18m` smooth fade-out) for terrain materials carrying `heightPng`.
 */
const CS_WORLD_TERRAIN_ARRAY_SHADER = `Shader "Ashfox/WorldTerrainArray"
{
    Properties
    {
        _BaseArr ("Base Texture2DArray", 2DArray) = "" {}
        _OrmhArr ("ORMH Texture2DArray", 2DArray) = "" {}
        _NormArr ("Normal Texture2DArray", 2DArray) = "" {}
        _AoLut ("AO LUT", 2D) = "white" {}
        _PomScale ("POM Height Scale", Range(0, 0.1)) = ${f(T.pomHeightScale)}
        _PomFadeStart ("POM Fade Start", Float) = ${f(T.pomFadeStartM)}
        _PomFadeEnd ("POM Fade End", Float) = ${f(T.pomFadeEndM)}
        _MacroScales ("Macro Scales (24m, 96m)", Vector) = (24.0, 96.0, 0.0, 0.0)
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" }
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma target 4.5
            #include "UnityCG.cginc"

            UNITY_DECLARE_TEX2DARRAY(_BaseArr);
            UNITY_DECLARE_TEX2DARRAY(_OrmhArr);
            UNITY_DECLARE_TEX2DARRAY(_NormArr);
            sampler2D _AoLut;
            float _OrientMask[64];
            float _AshfoxPomEnable;
            float _PomScale;
            float _PomFadeStart;
            float _PomFadeEnd;
            float4 _MacroScales;

            struct appdata { float4 vertex : POSITION; float3 normal : NORMAL; float4 tangent : TANGENT; float2 uv : TEXCOORD0; float2 uv1 : TEXCOORD1; };
            struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float2 uv1 : TEXCOORD1; float3 worldPos : TEXCOORD2; float3 worldNorm : TEXCOORD3; float3 tView : TEXCOORD4; };

            float ashfoxCellHash(float2 c) { return frac(sin(dot(c, float2(127.1, 311.7))) * 43758.5453123); }
            float ashfoxSmoothNoise(float2 p)
            {
                float2 i = floor(p); float2 fr = frac(p);
                float2 u = fr * fr * (3.0 - 2.0 * fr);
                return lerp(lerp(ashfoxCellHash(i), ashfoxCellHash(i + float2(1.0, 0.0)), u.x), lerp(ashfoxCellHash(i + float2(0.0, 1.0)), ashfoxCellHash(i + float2(1.0, 1.0)), u.x), u.y);
            }
            float2x2 ashfoxCellDihedral(float2 cell)
            {
                int idx = (int)floor(ashfoxCellHash(cell) * 8.0) & 7;
                int rot = idx & 3;
                float2x2 r = float2x2(1.0, 0.0, 0.0, 1.0);
                if (rot == 1) r = float2x2(0.0, -1.0, 1.0, 0.0);
                else if (rot == 2) r = float2x2(-1.0, 0.0, 0.0, -1.0);
                else if (rot == 3) r = float2x2(0.0, 1.0, -1.0, 0.0);
                return (idx & 4) != 0 ? mul(r, float2x2(-1.0, 0.0, 0.0, 1.0)) : r;
            }
            float2 ashfoxOrientUv(float2 uv, float2 cell, float2x2 rotMat, bool doOrient)
            {
                float2 localUv = uv - cell;
                return doOrient ? (mul(rotMat, localUv - 0.5) + 0.5) : localUv;
            }

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv;
                o.uv1 = v.uv1;
                o.worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = UnityObjectToWorldNormal(v.normal);
                o.worldNorm = wn;
                float3 wt = UnityObjectToWorldDir(v.tangent.xyz);
                float3 wb = cross(wn, wt) * v.tangent.w;
                float3 wv = normalize(_WorldSpaceCameraPos - o.worldPos);
                o.tView = float3(dot(wv, wt), dot(wv, wb), max(abs(dot(wv, wn)), 0.25));
                return o;
            }

            float2 ashfoxPomArrUv(float2 baseUv, float2 ddxUv, float2 ddyUv, float3 tView, float dist, float layer, float2 cell, float2x2 rotMat, bool doOrient)
            {
                float fade = 1.0 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                if (_AshfoxPomEnable < 0.5 || fade <= 0.002) return baseUv;
                float layers = lerp(4.0, 8.0, 1.0 - saturate(abs(tView.z)));
                float layerDepth = 1.0 / layers;
                float curLayer = 0.0;
                float2 deltaUv = ((tView.xy / tView.z) * (_PomScale * fade)) / layers;
                float2 rDdx = doOrient ? mul(rotMat, ddxUv) : ddxUv;
                float2 rDdy = doOrient ? mul(rotMat, ddyUv) : ddyUv;
                float2 curUv = baseUv;
                float curH = 1.0 - _OrmhArr.SampleGrad(sampler_OrmhArr, float3(ashfoxOrientUv(curUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a;
                for (int k = 0; k < 8; k++)
                {
                    if ((float)k >= layers || curLayer >= curH) break;
                    curUv -= deltaUv;
                    curLayer += layerDepth;
                    curH = 1.0 - _OrmhArr.SampleGrad(sampler_OrmhArr, float3(ashfoxOrientUv(curUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a;
                }
                float2 prevUv = curUv + deltaUv;
                float afterH = curH - curLayer;
                float beforeH = (1.0 - _OrmhArr.SampleGrad(sampler_OrmhArr, float3(ashfoxOrientUv(prevUv, cell, rotMat, doOrient), layer), rDdx, rDdy).a) - (curLayer - layerDepth);
                float denom = beforeH - afterH;
                float w = saturate(-afterH / max(denom, 0.0001));
                return baseUv + clamp(lerp(curUv, prevUv, w) - baseUv, float2(-0.02, -0.02), float2(0.02, 0.02));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 63.0);
                float dist = length(_WorldSpaceCameraPos - i.worldPos);
                bool farTier = dist > ${f(T.pomMidTierMaxM)};
                bool doOrient = !farTier && (_OrientMask[(int)layer] > 0.5) && (abs(i.worldNorm.y) > 0.6);
                float2 cell = floor(i.uv + 1e-4);
                float2x2 rotMat = doOrient ? ashfoxCellDihedral(cell) : float2x2(1.0, 0.0, 0.0, 1.0);
                float2 ddxUv = ddx(i.uv); float2 ddyUv = ddy(i.uv);
                float2 pomUv = (_AshfoxPomEnable > 0.5 && dist <= _PomFadeEnd) ? ashfoxPomArrUv(i.uv, ddxUv, ddyUv, i.tView, dist, layer, cell, rotMat, doOrient) : i.uv;
                float2 sampleUv = ashfoxOrientUv(pomUv, cell, rotMat, doOrient);
                float2 gX = doOrient ? mul(rotMat, ddxUv) : ddxUv;
                float2 gY = doOrient ? mul(rotMat, ddyUv) : ddyUv;
                fixed4 col = _BaseArr.SampleGrad(sampler_BaseArr, float3(sampleUv, layer), gX, gY);
                float4 ormh = _OrmhArr.SampleGrad(sampler_OrmhArr, float3(sampleUv, layer), gX, gY);
                if (!farTier)
                {
                    float3 mapN = _NormArr.SampleGrad(sampler_NormArr, float3(sampleUv, layer), gX, gY).xyz * 2.0 - 1.0;
                    if (doOrient) mapN.xy = mul(transpose(rotMat), mapN.xy);
                    col.rgb *= saturate(0.85 + 0.15 * mapN.z);
                }
                float m24 = ashfoxSmoothNoise(i.worldPos.xz / max(_MacroScales.x, 1.0) + i.worldPos.y * 0.015) * 2.0 - 1.0;
                float m96 = ashfoxSmoothNoise(i.worldPos.xz / max(_MacroScales.y, 1.0) + float2(17.3, 9.1)) * 2.0 - 1.0;
                float macro = clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
                float3 macroTint = lerp(float3(0.97, 0.99, 1.02), float3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
                float skyAo = tex2D(_AoLut, float2(i.uv1.x, 0.5)).r * lerp(1.0, ormh.r, 0.55);
                col.rgb *= (1.0 + 0.07 * macro) * macroTint * lerp(0.55, 1.0, skyAo);
                return col;
            }
            ENDHLSL
        }
    }
}`;

export const CS_WORLD_WATER_PLANAR_FIELDS: readonly string[] = [
  `        public const int AshfoxReflDetailLayer = ${ASHFOX_REFL_DETAIL_LAYER};`,
  `        private const float AshfoxReflMaxFarM = ${f(T.reflMaxFarM)}f;`,
  `        private const int AshfoxReflMaxResPx = ${T.reflMaxResolutionPx};`,
  `        private const float AshfoxReflMicroPropRadiusM = ${f(T.reflMicroPropRadiusM)}f;`,
  '        private Camera _reflCam; private RenderTexture _reflRt; private float _waterPlaneY; private int _reflDownsample = 2; private int _reflMask = ~0;',
  '        private bool _uwFogSaved; private bool _savedFogEnabled; private FogMode _savedFogMode; private Color _savedFogColor; private float _savedFogDensity;',
  `        public const string AshfoxWorldTerrainArrayShader = ${JSON.stringify(CS_WORLD_TERRAIN_ARRAY_SHADER)};`,
  '        public const string AshfoxWorldTerrainPomShader = AshfoxWorldTerrainArrayShader;',
];

export const CS_WORLD_WATER_PLANAR_METHODS: readonly string[] = [
  '        public void ConfigurePlanarReflection(Camera mainCam, float waterY = 0f, int downsample = 2, int reflectMask = ~0)',
  '        {',
  '            _waterPlaneY = waterY; _reflDownsample = Mathf.Clamp(downsample, 1, 4); _reflMask = reflectMask;',
  '            if (_reflCam == null) {',
  '                var go = new GameObject("AshfoxWaterReflCam") { hideFlags = HideFlags.HideAndDontSave };',
  '                _reflCam = go.AddComponent<Camera>(); _reflCam.enabled = false;',
  '            }',
  '            if (mainCam != null) _reflCam.CopyFrom(mainCam);',
  '        }',
  '        private RenderTexture EnsureReflectionTarget(int camW, int camH)',
  '        {',
  '            float scale = Mathf.Min(1f / _reflDownsample, (float)AshfoxReflMaxResPx / Mathf.Max(1, Mathf.Max(camW, camH)));',
  '            int w = Mathf.Max(2, Mathf.FloorToInt(camW * scale)); int h = Mathf.Max(2, Mathf.FloorToInt(camH * scale));',
  '            if (_reflRt != null && _reflRt.width == w && _reflRt.height == h) return _reflRt;',
  '            if (_reflRt != null) _reflRt.Release();',
  '            _reflRt = new RenderTexture(w, h, 16, RenderTextureFormat.DefaultHDR) { filterMode = FilterMode.Bilinear, wrapMode = TextureWrapMode.Clamp };',
  '            _reflRt.Create(); return _reflRt;',
  '        }',
  '        private void PushWaterFloat(string prop, float val) { Shader.SetGlobalFloat(prop, val); if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetFloat(prop, val); }',
  '        private void PushWaterMatrix(string prop, Matrix4x4 val) { Shader.SetGlobalMatrix(prop, val); if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetMatrix(prop, val); }',
  '        private void PushWaterTex(string prop, Texture val) { Shader.SetGlobalTexture(prop, val); if (_waterMaterial != null && _waterMaterial.HasProperty(prop)) _waterMaterial.SetTexture(prop, val); }',
  '        public float UpdateUnderwaterOptics(Camera mainCam, float waterY = float.NaN)',
  '        {',
  '            if (!float.IsNaN(waterY)) _waterPlaneY = waterY;',
  '            if (mainCam == null) return 0f;',
  '            float t = Mathf.Clamp01((_waterPlaneY + 0.08f - mainCam.transform.position.y) / 0.20f);',
  '            float uw = t * t * (3f - 2f * t);',
  '            PushWaterFloat("_WaterPlaneY", _waterPlaneY);',
  '            PushWaterFloat("_UnderwaterFactor", uw);',
  '            Shader.SetGlobalFloat("_AshfoxUnderwater", uw);',
  '            if (uw > 0.01f) {',
  '                if (!_uwFogSaved) { _savedFogEnabled = RenderSettings.fog; _savedFogMode = RenderSettings.fogMode; _savedFogColor = RenderSettings.fogColor; _savedFogDensity = RenderSettings.fogDensity; _uwFogSaved = true; }',
  `                var uwCol = new Color(${UW_TINT_RGB});`,
  '                RenderSettings.fog = true; RenderSettings.fogMode = FogMode.ExponentialSquared;',
  '                RenderSettings.fogColor = Color.Lerp(_savedFogColor, uwCol, uw);',
  '                RenderSettings.fogDensity = Mathf.Lerp(_savedFogDensity, 0.055f, uw);',
  '            } else if (_uwFogSaved) {',
  '                RenderSettings.fog = _savedFogEnabled; RenderSettings.fogMode = _savedFogMode; RenderSettings.fogColor = _savedFogColor; RenderSettings.fogDensity = _savedFogDensity; _uwFogSaved = false;',
  '            }',
  '            return uw;',
  '        }',
  '        private bool HasVisibleWaterInFrustum(Camera mainCam)',
  '        {',
  '            if (Root == null) return false;',
  '            var planes = GeometryUtility.CalculateFrustumPlanes(mainCam);',
  '            foreach (var r in Root.GetComponentsInChildren<Renderer>(true)) {',
  '                if (IsWaterRenderer(r) && r.enabled && r.gameObject.activeInHierarchy && GeometryUtility.TestPlanesAABB(planes, r.bounds)) return true;',
  '            }',
  '            return false;',
  '        }',
  '        public void RenderPlanarReflection(Camera mainCam)',
  '        {',
  '            if (_disposed || mainCam == null) { PushWaterFloat("_HasPlanarRefl", 0f); return; }',
  '            mainCam.cullingMask |= (1 << AshfoxReflDetailLayer);',
  '            float uw = UpdateUnderwaterOptics(mainCam);',
  '            if (uw > 0.5f || mainCam.transform.position.y < _waterPlaneY + 0.02f || !HasVisibleWaterInFrustum(mainCam)) { PushWaterFloat("_HasPlanarRefl", 0f); return; }',
  '            if (_reflCam == null) ConfigurePlanarReflection(mainCam, _waterPlaneY, _reflDownsample, _reflMask);',
  '            _reflCam.CopyFrom(mainCam); _reflCam.enabled = false; _reflCam.farClipPlane = Mathf.Min(mainCam.farClipPlane, AshfoxReflMaxFarM);',
  '            var rt = EnsureReflectionTarget(Mathf.Max(64, mainCam.pixelWidth), Mathf.Max(64, mainCam.pixelHeight));',
  '            var reflMat = Matrix4x4.identity; reflMat.m11 = -1f; reflMat.m13 = 2f * _waterPlaneY;',
  '            _reflCam.worldToCameraMatrix = mainCam.worldToCameraMatrix * reflMat;',
  `            var cpos = _reflCam.worldToCameraMatrix.MultiplyPoint(new Vector3(0f, _waterPlaneY - ${f(T.planarClipBiasM)}f, 0f));`,
  '            var cnorm = _reflCam.worldToCameraMatrix.MultiplyVector(Vector3.up).normalized;',
  '            var clipPlane = new Vector4(cnorm.x, cnorm.y, cnorm.z, -Vector3.Dot(cpos, cnorm));',
  '            _reflCam.projectionMatrix = mainCam.CalculateObliqueMatrix(clipPlane);',
  '            _reflCam.cullingMask = (_reflMask & mainCam.cullingMask) & ~(1 << AshfoxReflDetailLayer); _reflCam.targetTexture = rt;',
  '            var hidden = new List<Renderer>();',
  '            if (Root != null) foreach (var r in Root.GetComponentsInChildren<Renderer>(true)) { if (IsWaterRenderer(r) && r.enabled) { r.enabled = false; hidden.Add(r); } }',
  '            bool prevInvert = GL.invertCulling; GL.invertCulling = true;',
  '            try { Shader.SetGlobalFloat("_AshfoxPomEnable", 0f); _reflCam.Render(); } finally { Shader.SetGlobalFloat("_AshfoxPomEnable", 1f); GL.invertCulling = prevInvert; _reflCam.targetTexture = null; foreach (var r in hidden) if (r != null) r.enabled = true; }',
  '            var vp = GL.GetGPUProjectionMatrix(_reflCam.projectionMatrix, true) * _reflCam.worldToCameraMatrix;',
  '            PushWaterTex("_ReflectionTex", rt); PushWaterMatrix("_AshfoxWaterReflVP", vp); PushWaterFloat("_HasPlanarRefl", 1f);',
  '        }',
  `        public static Texture2DArray BuildTerrainTexture2DArray(Texture2D atlas, int cols, int rows, int tilePx, int layerCount, bool linear)`,
  '        {',
  '            if (atlas == null || cols <= 0 || tilePx <= 0 || layerCount <= 0) return null;',
  '            var arr = new Texture2DArray(tilePx, tilePx, layerCount, atlas.format, true, linear) { wrapMode = TextureWrapMode.Repeat, filterMode = FilterMode.Trilinear, anisoLevel = 16 };',
  '            for (int l = 0; l < layerCount; l++)',
  '            {',
  '                int x0 = (l % cols) * tilePx; int y0 = atlas.height - (l / cols + 1) * tilePx;',
  '                if (x0 + tilePx > atlas.width || y0 < 0) continue;',
  '                Graphics.CopyTexture(atlas, 0, 0, x0, y0, tilePx, tilePx, arr, l, 0, 0, 0);',
  '            }',
  '            arr.Apply(true, false); return arr;',
  '        }',
  `        public static void BindTerrainArray(GameObject scope, Texture2DArray baseArr, Texture2DArray ormhArr, Texture2DArray normArr, float[] orientMask = null, float scale = ${f(T.pomHeightScale)}f, float fadeEnd = ${f(T.pomFadeEndM)}f)`,
  '        {',
  '            Shader.SetGlobalFloat("_AshfoxPomEnable", 1f);',
  '            if (scope == null || baseArr == null) return;',
  '            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) {',
  '                foreach (var m in r.sharedMaterials) {',
  '                    if (m == null || IsWaterRenderer(r)) continue;',
  '                    if (m.HasProperty("_BaseArr")) m.SetTexture("_BaseArr", baseArr);',
  '                    if (m.HasProperty("_OrmhArr") && ormhArr != null) m.SetTexture("_OrmhArr", ormhArr);',
  '                    if (m.HasProperty("_NormArr") && normArr != null) m.SetTexture("_NormArr", normArr);',
  '                    if (orientMask != null && m.HasProperty("_OrientMask")) m.SetFloatArray("_OrientMask", orientMask);',
  '                    if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", scale);',
  '                    if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd);',
  '                }',
  '            }',
  '        }',
  `        public static void BindTerrainPom(GameObject scope, Texture2D heightMap, float scale = ${f(T.pomHeightScale)}f, float fadeEnd = ${f(T.pomFadeEndM)}f)`,
  '        {',
  '            if (scope == null || heightMap == null) return;',
  '            foreach (var r in scope.GetComponentsInChildren<Renderer>(true)) {',
  '                foreach (var m in r.sharedMaterials) {',
  '                    if (m == null || IsWaterRenderer(r)) continue;',
  '                    if (m.HasProperty("_ParallaxMap")) { m.SetTexture("_ParallaxMap", heightMap); if (m.HasProperty("_Parallax")) m.SetFloat("_Parallax", scale); m.EnableKeyword("_PARALLAXMAP"); }',
  '                    if (m.HasProperty("_HeightMap")) { m.SetTexture("_HeightMap", heightMap); if (m.HasProperty("_PomScale")) m.SetFloat("_PomScale", scale); if (m.HasProperty("_PomFadeEnd")) m.SetFloat("_PomFadeEnd", fadeEnd); }',
  '                }',
  '            }',
  '        }',
  '        private void DisposePlanarWater()',
  '        {',
  '            if (_uwFogSaved) { RenderSettings.fog = _savedFogEnabled; RenderSettings.fogMode = _savedFogMode; RenderSettings.fogColor = _savedFogColor; RenderSettings.fogDensity = _savedFogDensity; _uwFogSaved = false; }',
  '            if (_reflRt != null) { _reflRt.Release(); UnityEngine.Object.Destroy(_reflRt); _reflRt = null; }',
  '            if (_reflCam != null) { UnityEngine.Object.Destroy(_reflCam.gameObject); _reflCam = null; }',
  '        }',
];
