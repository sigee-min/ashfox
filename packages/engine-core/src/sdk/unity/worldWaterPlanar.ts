import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;
const UW_TINT_RGB = T.underwaterTint.map(f).join('f, ') + 'f';

/**
 * Unity HLSL shader (`Ashfox/WorldTerrainPom`) implementing distance-faded Parallax
 * Occlusion Mapping (`0-18m` smooth fade-out) for terrain materials carrying `heightPng`.
 */
const CS_WORLD_TERRAIN_POM_SHADER = `Shader "Ashfox/WorldTerrainPom"
{
    Properties
    {
        _MainTex ("Base Albedo", 2D) = "white" {}
        _BumpMap ("Normal Map", 2D) = "bump" {}
        _HeightMap ("Height Map", 2D) = "gray" {}
        _PomScale ("POM Height Scale", Range(0, 0.1)) = ${f(T.pomHeightScale)}
        _PomFadeStart ("POM Fade Start", Float) = ${f(T.pomFadeStartM)}
        _PomFadeEnd ("POM Fade End", Float) = ${f(T.pomFadeEndM)}
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" }
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"

            sampler2D _MainTex;
            sampler2D _BumpMap;
            sampler2D _HeightMap;
            float _PomScale;
            float _PomFadeStart;
            float _PomFadeEnd;

            struct appdata { float4 vertex : POSITION; float3 normal : NORMAL; float4 tangent : TANGENT; float2 uv : TEXCOORD0; };
            struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float3 worldPos : TEXCOORD1; float3 tView : TEXCOORD2; };

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv;
                o.worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = UnityObjectToWorldNormal(v.normal);
                float3 wt = UnityObjectToWorldDir(v.tangent.xyz);
                float3 wb = cross(wn, wt) * v.tangent.w;
                float3 wv = normalize(_WorldSpaceCameraPos - o.worldPos);
                o.tView = float3(dot(wv, wt), dot(wv, wb), max(abs(dot(wv, wn)), 0.25));
                return o;
            }

            float2 ashfoxParallaxOcclusionMapping(float2 baseUv, float3 tView, float dist)
            {
                float fade = 1.0 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                if (fade <= 0.002) return baseUv;
                float layers = 8.0;
                float layerDepth = 1.0 / layers;
                float curLayer = 0.0;
                float2 deltaUv = ((tView.xy / tView.z) * (_PomScale * fade)) / layers;
                float2 curUv = baseUv;
                float curH = 1.0 - tex2D(_HeightMap, curUv).r;
                for (int k = 0; k < 8; k++)
                {
                    if (curLayer >= curH) break;
                    curUv -= deltaUv;
                    curLayer += layerDepth;
                    curH = 1.0 - tex2D(_HeightMap, curUv).r;
                }
                float2 prevUv = curUv + deltaUv;
                float afterH = curH - curLayer;
                float beforeH = (1.0 - tex2D(_HeightMap, prevUv).r) - (curLayer - layerDepth);
                float denom = beforeH - afterH;
                float w = saturate(-afterH / max(denom, 0.0001));
                return baseUv + clamp(lerp(curUv, prevUv, w) - baseUv, float2(-0.02, -0.02), float2(0.02, 0.02));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float dist = length(_WorldSpaceCameraPos - i.worldPos);
                float2 uv = ashfoxParallaxOcclusionMapping(i.uv, i.tView, dist);
                return tex2D(_MainTex, uv);
            }
            ENDHLSL
        }
    }
}`;

export const CS_WORLD_WATER_PLANAR_FIELDS: readonly string[] = [
  '        private Camera _reflCam; private RenderTexture _reflRt; private float _waterPlaneY; private int _reflDownsample = 2; private int _reflMask = ~0;',
  '        private bool _uwFogSaved; private bool _savedFogEnabled; private FogMode _savedFogMode; private Color _savedFogColor; private float _savedFogDensity;',
  `        public const string AshfoxWorldTerrainPomShader = ${JSON.stringify(CS_WORLD_TERRAIN_POM_SHADER)};`,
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
  '            int w = Mathf.Max(2, camW / _reflDownsample); int h = Mathf.Max(2, camH / _reflDownsample);',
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
  '        public void RenderPlanarReflection(Camera mainCam)',
  '        {',
  '            if (_disposed || mainCam == null) { PushWaterFloat("_HasPlanarRefl", 0f); return; }',
  '            float uw = UpdateUnderwaterOptics(mainCam);',
  '            if (uw > 0.5f || mainCam.transform.position.y < _waterPlaneY + 0.02f) { PushWaterFloat("_HasPlanarRefl", 0f); return; }',
  '            if (_reflCam == null) ConfigurePlanarReflection(mainCam, _waterPlaneY, _reflDownsample, _reflMask);',
  '            _reflCam.CopyFrom(mainCam); _reflCam.enabled = false;',
  '            var rt = EnsureReflectionTarget(Mathf.Max(64, mainCam.pixelWidth), Mathf.Max(64, mainCam.pixelHeight));',
  '            var reflMat = Matrix4x4.identity; reflMat.m11 = -1f; reflMat.m13 = 2f * _waterPlaneY;',
  '            _reflCam.worldToCameraMatrix = mainCam.worldToCameraMatrix * reflMat;',
  `            var cpos = _reflCam.worldToCameraMatrix.MultiplyPoint(new Vector3(0f, _waterPlaneY - ${f(T.planarClipBiasM)}f, 0f));`,
  '            var cnorm = _reflCam.worldToCameraMatrix.MultiplyVector(Vector3.up).normalized;',
  '            var clipPlane = new Vector4(cnorm.x, cnorm.y, cnorm.z, -Vector3.Dot(cpos, cnorm));',
  '            _reflCam.projectionMatrix = mainCam.CalculateObliqueMatrix(clipPlane);',
  '            _reflCam.cullingMask = _reflMask; _reflCam.targetTexture = rt;',
  '            var hidden = new List<Renderer>();',
  '            if (Root != null) foreach (var r in Root.GetComponentsInChildren<Renderer>(true)) { if (IsWaterRenderer(r) && r.enabled) { r.enabled = false; hidden.Add(r); } }',
  '            bool prevInvert = GL.invertCulling; GL.invertCulling = true;',
  '            try { _reflCam.Render(); } finally { GL.invertCulling = prevInvert; _reflCam.targetTexture = null; foreach (var r in hidden) if (r != null) r.enabled = true; }',
  '            var vp = GL.GetGPUProjectionMatrix(_reflCam.projectionMatrix, true) * _reflCam.worldToCameraMatrix;',
  '            PushWaterTex("_ReflectionTex", rt); PushWaterMatrix("_AshfoxWaterReflVP", vp); PushWaterFloat("_HasPlanarRefl", 1f);',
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
