import { WORLD_ATMO_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_ATMO_TUNING;
const f = formatShaderFloat;

/**
 * Unity skybox shader (`Ashfox/WorldSky`) implementing parity with Three.js & Godot:
 * Rayleigh zenith-to-horizon gradient, luminous horizon haze, Henyey-Greenstein Mie
 * solar halo + disc, and multi-layered sunlit cumulus clouds.
 */
export const CS_WORLD_SKY_SHADER = `Shader "Ashfox/WorldSky"
{
    Properties
    {
        _ZenithColor ("Zenith Color", Color) = (0.28, 0.50, 0.79, 1)
        _HorizonColor ("Horizon Color", Color) = (0.81, 0.89, 0.97, 1)
        _HazeColor ("Haze Color", Color) = (0.81, 0.89, 0.97, 1)
        _GroundColor ("Ground Color", Color) = (0.28, 0.34, 0.42, 1)
        _SunDir ("Sun Direction", Vector) = (0.45, 0.78, -0.42, 0)
        _SunColor ("Sun Color", Color) = (1, 0.96, 0.88, 1)
        _CloudCover ("Cloud Coverage", Range(0, 1)) = ${T.cloudCoverage}
        _SkyTime ("Sky Time", Float) = 0
    }
    SubShader
    {
        Tags { "Queue"="Background" "RenderType"="Background" "PreviewType"="Skybox" }
        Cull Off ZWrite Off

        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"

            float4 _ZenithColor;
            float4 _HorizonColor;
            float4 _HazeColor;
            float4 _GroundColor;
            float4 _SunDir;
            float4 _SunColor;
            float _CloudCover;
            float _SkyTime;

            struct appdata { float4 vertex : POSITION; };
            struct v2f { float4 pos : SV_POSITION; float3 dir : TEXCOORD0; };

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.dir = normalize(v.vertex.xyz);
                return o;
            }

            float hash21(float2 p) { return frac(sin(dot(p, float2(127.1, 311.7))) * 43758.5453); }

            float noise2d(float2 p)
            {
                float2 i = floor(p);
                float2 f = frac(p);
                float2 u = f * f * (3.0 - 2.0 * f);
                return lerp(lerp(hash21(i), hash21(i + float2(1.0, 0.0)), u.x), lerp(hash21(i + float2(0.0, 1.0)), hash21(i + float2(1.0, 1.0)), u.x), u.y);
            }

            float fbm(float2 p)
            {
                float v = 0.0;
                float a = 0.5;
                for (int i = 0; i < 5; i++) { v += a * noise2d(p); p = p * 2.03 + float2(11.7, 7.3); a *= 0.5; }
                return v;
            }

            float hgPhase(float cosTheta, float g)
            {
                float g2 = g * g;
                return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
            }

            float cumulusDensity(float2 uv)
            {
                float2 warp = float2(fbm(uv * 0.65), fbm(uv * 0.65 + float2(5.2, 1.3))) * 0.32;
                float d = fbm(uv + warp);
                float puff = fbm((uv + warp) * 2.35 + float2(2.7, 4.1));
                return d * 0.72 + puff * 0.28;
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float3 dir = normalize(i.dir);
                float h = dir.y;
                float up = saturate(h);

                float3 col = lerp(_HorizonColor.rgb, _ZenithColor.rgb, 1.0 - exp(-up * ${f(T.rayleighZenithPower)}));
                col = lerp(col, _HazeColor.rgb, exp(-up * ${f(T.horizonHazeFalloff)}) * ${f(T.horizonHazeStrength)});
                col = lerp(col, lerp(_HazeColor.rgb, _GroundColor.rgb, 0.45), smoothstep(0.0, -0.18, h));

                float3 sdir = normalize(_SunDir.xyz);
                float sdRaw = clamp(dot(dir, sdir), -1.0, 1.0);
                float sd = max(sdRaw, 0.0);
                float mie = hgPhase(sdRaw, ${f(T.mieAnisotropy)});
                col += _SunColor.rgb * (mie * ${f(T.mieGlowStrength)} + pow(sd, ${f(T.sunHaloWidePower)}) * ${f(T.sunHaloWideGain)} + pow(sd, ${f(T.sunHaloCorePower)}) * ${f(T.sunHaloCoreGain)});

                if (h > 0.0 && _CloudCover > 0.0)
                {
                    float2 baseUv = dir.xz / (h + 0.14);
                    float2 uv1 = baseUv * ${f(T.cloudLayer1Scale)} + float2(_SkyTime * ${f(T.cloudSpeedX)}, _SkyTime * ${f(T.cloudSpeedZ)});
                    float shape1 = cumulusDensity(uv1);
                    float thr1 = 0.65 - _CloudCover * 0.42;
                    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
                    float2 sunStep = normalize(sdir.xz + float2(0.0001, 0.0)) * 0.12;
                    float dSun = cumulusDensity(uv1 + sunStep);
                    float selfShadow = smoothstep(-0.14, 0.14, dSun - shape1);
                    float underShade = smoothstep(0.36, 0.78, shape1);
                    float3 cloudTop = lerp(float3(1.0, 0.99, 0.97), _SunColor.rgb * 1.06, ${f(T.cloudWarmTopMix)}) * (1.0 + pow(sd, 4.0) * 0.35);
                    float3 cloudShade = lerp(float3(0.44, 0.54, 0.70), _ZenithColor.rgb, 0.46) * 0.82;
                    float3 col1 = lerp(cloudTop, cloudShade, saturate(selfShadow * 0.66 + underShade * 0.34) * 0.84);

                    float2 uv2 = baseUv * ${f(T.cloudLayer2Scale)} + float2(_SkyTime * ${f(T.cloudSpeedX * 1.45)}, _SkyTime * ${f(T.cloudSpeedZ * 0.8)}) + float2(17.3, -9.1);
                    float shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + float2(5.7, 3.1)) * 0.35;
                    float thr2 = 0.68 - _CloudCover * 0.38;
                    float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
                    float3 col2 = lerp(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));

                    float fade = smoothstep(${f(T.cloudHorizonFadeMin)}, ${f(T.cloudHorizonFadeMax)}, h);
                    float cloudAlpha = saturate(max(c1, c2) * fade * ${f(T.cloudDensityOpacity)});
                    float3 cloudCol = lerp(col2, col1, smoothstep(0.05, 0.55, c1));
                    col = lerp(col, cloudCol, cloudAlpha);
                }

                float disc = smoothstep(${f(T.sunDiscInnerCos)}, ${f(T.sunDiscOuterCos)}, sd);
                col += _SunColor.rgb * disc * ${f(T.sunDiscIntensity)};
                return fixed4(col, 1.0);
            }
            ENDHLSL
        }
    }
}
`;

export const CS_WORLD_ATMO_FIELDS: readonly string[] = [
  '        private Light _sunLight; private Material _skyboxMat; private float _skyTime;',
];

export const CS_WORLD_ATMO_METHODS: readonly string[] = [
  '        private static Color ParseHexColor(string hex, Color fallback) => !string.IsNullOrEmpty(hex) && ColorUtility.TryParseHtmlString(hex, out var c) ? c : fallback;',
  '        private AshfoxWorldTimeStage ResolveActiveTimeStage()',
  '        {',
  '            var list = Manifest.worldState?.timeStages;',
  '            if (list == null || list.Length == 0) return new AshfoxWorldTimeStage { stage = "noon", sunElevationDeg = ' +
    f(T.fallbackSunElevationDeg) +
    'f, sunAzimuthDeg = ' +
    f(T.fallbackSunAzimuthDeg) +
    `f, skyColor = "${T.fallbackSkyColor}", horizonColor = "${T.fallbackHorizonColor}", fogColor = "${T.fallbackFogColor}", fogDensity = ` +
    f(T.fallbackFogDensity) +
    'f };',
  '            foreach (var s in list) if (s.stage == ActiveTimeStage) return s;',
  '            foreach (var s in list) if (s.stage == Manifest.worldState.defaultStage) return s;',
  '            foreach (var s in list) if (s.stage == "noon") return s;',
  '            return list[0];',
  '        }',
  '        private float ActiveWeatherFogMultiplier()',
  '        {',
  '            var list = Manifest.worldState?.weatherPresets;',
  '            if (list != null) foreach (var w in list) if (w.preset == ActiveWeather) return Mathf.Max(0.1f, w.fogMultiplier);',
  '            return 1f;',
  '        }',
  '        public void ConfigureWorldAtmosphere(Light sunLight = null, Material skyboxMat = null, Component postVolume = null)',
  '        {',
  '            _sunLight = sunLight;',
  '            if (skyboxMat != null) _skyboxMat = skyboxMat;',
  '            else if (_skyboxMat == null) { var sh = Shader.Find("Ashfox/WorldSky"); if (sh != null) _skyboxMat = new Material(sh); }',
  '            if (_skyboxMat != null) RenderSettings.skybox = _skyboxMat;',
  `            QualitySettings.shadowCascades = ${T.csmCascades >= 4 ? 4 : 4};`,
  `            QualitySettings.shadowDistance = ${f(T.csmMaxFar)}f;`,
  '            QualitySettings.shadowCascade4Split = new Vector3(0.08f, 0.24f, 0.56f);',
  '            ApplyAtmosphereStage();',
  '            if (postVolume != null) ConfigureWorldPostVolume(postVolume);',
  '        }',
  '        private static void SetUrpOverride(object profile, string typeName, Action<object> configure)',
  '        {',
  '            if (profile == null) return;',
  '            var compType = Type.GetType(typeName + ", Unity.RenderPipelines.Universal.Runtime") ?? Type.GetType(typeName + ", Unity.RenderPipelines.Core.Runtime");',
  '            if (compType == null) return;',
  '            var pType = profile.GetType();',
  '            var list = (pType.GetField("components")?.GetValue(profile) ?? pType.GetProperty("components")?.GetValue(profile)) as System.Collections.IList;',
  '            if (list == null) return;',
  '            foreach (var item in list) { if (compType.IsInstanceOfType(item)) { configure(item); return; } }',
  '        }',
  '        private static void SetParamValue(object comp, string fieldName, object val)',
  '        {',
  '            var f = comp?.GetType().GetField(fieldName);',
  '            var p = f?.GetValue(comp);',
  '            if (p == null) return;',
  '            var pt = p.GetType();',
  '            pt.GetProperty("overrideState")?.SetValue(p, true);',
  '            pt.GetField("overrideState")?.SetValue(p, true);',
  '            pt.GetProperty("value")?.SetValue(p, val);',
  '            pt.GetField("value")?.SetValue(p, val);',
  '        }',
  '        public static void ConfigureWorldPostVolume(Component volume)',
  '        {',
  '            if (volume == null) return;',
  '            var profile = volume.GetType().GetProperty("sharedProfile")?.GetValue(volume) ?? volume.GetType().GetProperty("profile")?.GetValue(volume);',
  '            if (profile == null) return;',
  '            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Tonemapping", c => {',
  '                var modeEnum = Type.GetType("UnityEngine.Rendering.Universal.TonemappingMode, Unity.RenderPipelines.Universal.Runtime");',
  '                if (modeEnum != null) SetParamValue(c, "mode", Enum.Parse(modeEnum, "ACES"));',
  '            });',
  `            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Bloom", c => { SetParamValue(c, "intensity", ${f(T.bloomStrength)}f); SetParamValue(c, "threshold", ${f(T.bloomThreshold)}f); SetParamValue(c, "scatter", ${f(T.bloomRadius)}f); });`,
  `            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.ColorAdjustments", c => { SetParamValue(c, "contrast", ${(T.gradeContrast - 1) * 100}f); SetParamValue(c, "saturation", ${T.gradeVibrance * 100}f); SetParamValue(c, "postExposure", ${f(T.acesExposure - 1)}f); });`,
  `            SetUrpOverride(profile, "UnityEngine.Rendering.Universal.Vignette", c => { SetParamValue(c, "intensity", ${f(T.gradeVignette)}f); });`,
  '        }',
  '        public void ApplyAtmosphereStage()',
  '        {',
  '            var st = ResolveActiveTimeStage();',
  '            float elDeg = st.sunElevationDeg; float azDeg = st.sunAzimuthDeg;',
  '            float daylight = Mathf.Clamp01((elDeg + 6f) / 24f);',
  '            float lightEl = elDeg >= 0f ? elDeg : Mathf.Max(18f, -elDeg + 10f);',
  '            float az = azDeg * Mathf.Deg2Rad; float el = lightEl * Mathf.Deg2Rad; float trueEl = elDeg * Mathf.Deg2Rad;',
  '            var lightDirGltf = new Vector3(Mathf.Sin(az) * Mathf.Cos(el), Mathf.Sin(el), Mathf.Cos(az) * Mathf.Cos(el)).normalized;',
  '            var sunDirGltf = new Vector3(Mathf.Sin(az) * Mathf.Cos(trueEl), Mathf.Sin(trueEl), Mathf.Cos(az) * Mathf.Cos(trueEl)).normalized;',
  '            var lightDir = new Vector3(AshfoxGltfSpace.ToUnityX(lightDirGltf.x), lightDirGltf.y, lightDirGltf.z).normalized;',
  '            var sunDir = new Vector3(AshfoxGltfSpace.ToUnityX(sunDirGltf.x), sunDirGltf.y, sunDirGltf.z).normalized;',
  '            float warmth = 1f - Mathf.Clamp01((lightEl - 12f) / 42f);',
  '            var sunCol = Color.Lerp(new Color(1f, 0.961f, 0.894f), new Color(1f, 0.729f, 0.451f), warmth * 0.72f);',
  '            if (daylight < 1f) sunCol = Color.Lerp(new Color(0.604f, 0.690f, 0.902f), sunCol, daylight);',
  `            float sunInt = Mathf.Lerp(${f(T.sunNightIntensity)}f, ${f(T.sunDayIntensity)}f + (1f - warmth) * 0.45f, daylight);`,
  `            var zenith = ParseHexColor(st.skyColor, new Color(0.28f, 0.50f, 0.79f)) * 0.94f;`,
  '            var horizon = ParseHexColor(st.horizonColor, new Color(0.81f, 0.89f, 0.97f));',
  '            var haze = Color.Lerp(ParseHexColor(st.fogColor, horizon), horizon, 0.32f);',
  '            RenderSettings.ambientMode = UnityEngine.Rendering.AmbientMode.Trilight;',
  `            RenderSettings.ambientSkyColor = Color.Lerp(zenith, Color.white, ${f(T.hemiSkyMixWhite)}f);`,
  '            RenderSettings.ambientEquatorColor = haze;',
  `            RenderSettings.ambientGroundColor = Color.Lerp(ParseHexColor("${T.hemiGroundCoolHex}", Color.gray), haze * 0.55f, 0.45f);`,
  '            RenderSettings.fog = true; RenderSettings.fogMode = FogMode.ExponentialSquared; RenderSettings.fogColor = haze;',
  `            RenderSettings.fogDensity = Mathf.Max(0f, st.fogDensity) * ActiveWeatherFogMultiplier();`,
  '            if (_sunLight != null) { _sunLight.type = LightType.Directional; _sunLight.shadows = LightShadows.Soft; _sunLight.color = sunCol; _sunLight.intensity = sunInt; _sunLight.shadowBias = 0.02f; _sunLight.shadowNormalBias = 0.45f; _sunLight.transform.rotation = Quaternion.LookRotation(-lightDir, Vector3.up); }',
  '            if (_skyboxMat != null) { _skyboxMat.SetColor("_ZenithColor", zenith); _skyboxMat.SetColor("_HorizonColor", horizon); _skyboxMat.SetColor("_HazeColor", haze); _skyboxMat.SetColor("_GroundColor", haze * 0.55f); _skyboxMat.SetVector("_SunDir", sunDir); _skyboxMat.SetColor("_SunColor", sunCol * (0.2f + 0.8f * daylight)); _skyboxMat.SetFloat("_CloudCover", ' +
    f(T.cloudCoverage) +
    'f); }',
  '            Shader.SetGlobalVector("_AshfoxSunDir", sunDir); Shader.SetGlobalColor("_AshfoxZenithColor", zenith); Shader.SetGlobalColor("_AshfoxHorizonColor", horizon);',
  `            Shader.SetGlobalFloat("_AshfoxAerialNear", ${f(T.aerialNearMeters)}f); Shader.SetGlobalFloat("_AshfoxAerialMid", ${f(T.aerialMidMeters)}f); Shader.SetGlobalFloat("_AshfoxAerialFar", ${f(T.aerialFarMeters)}f);`,
  '            DynamicGI.UpdateEnvironment();',
  '        }',
  '        public void UpdateAtmosphere(float dt)',
  '        {',
  '            if (_disposed || dt <= 0f) return;',
  '            _skyTime += dt;',
  '            Shader.SetGlobalFloat("_AshfoxSkyTime", _skyTime);',
  '            if (_skyboxMat != null) _skyboxMat.SetFloat("_SkyTime", _skyTime);',
  '        }',
];
