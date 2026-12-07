Shader "Ashfox/WorldTerrainArray"
{
    Properties
    {
        _BaseArr ("Base Texture2DArray", 2DArray) = "" {}
        _OrmhArr ("ORMH Texture2DArray", 2DArray) = "" {}
        _NormArr ("Normal Texture2DArray", 2DArray) = "" {}
        _AoLut ("AO LUT", 2D) = "white" {}
        _PomScale ("POM Height Scale", Range(0, 0.1)) = 0.035
        _PomFadeStart ("POM Fade Start", Float) = 5.0
        _PomFadeEnd ("POM Fade End", Float) = 10.0
        _UvScale ("UV Scale", Float) = 0.00390625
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
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"
            // @ashfox:tuning

            UNITY_DECLARE_TEX2DARRAY(_BaseArr);
            UNITY_DECLARE_TEX2DARRAY(_OrmhArr);
            UNITY_DECLARE_TEX2DARRAY(_NormArr);
            sampler2D _AoLut;

            CBUFFER_START(UnityPerMaterial)
                float _PomScale;
                float _PomFadeStart;
                float _PomFadeEnd;
                float _UvScale;
                float4 _MacroScales;
            CBUFFER_END

            float _AshfoxPomEnable;
            float _AshfoxCameraSubterranean;
            float _AshfoxSubOpeningCount;
            float4 _AshfoxSubOpenings[32];
            float _AshfoxSubZoneCount;
            float4 _AshfoxSubZonesXZ[16];
            float4 _AshfoxSubZonesY[16];
            float4 _AshfoxSunDir;
            float4 _AshfoxZenithColor;
            float4 _AshfoxHorizonColor;
            float _AshfoxAerialNear;
            float _AshfoxAerialMid;
            float _AshfoxAerialFar;

            float ashfoxComputeSubSkyAccess(float3 wp)
            {
                if (_AshfoxSubOpeningCount < 0.5 || _AshfoxSubZoneCount < 0.5) return 1.0;
                bool inside = false;
                for (int zi = 0; zi < 16; zi++)
                {
                    if ((float)zi >= _AshfoxSubZoneCount) break;
                    float4 xz = _AshfoxSubZonesXZ[zi];
                    float4 yy = _AshfoxSubZonesY[zi];
                    if (wp.x >= xz.x && wp.x <= xz.z && wp.z >= xz.y && wp.z <= xz.w && wp.y >= yy.x && wp.y <= yy.y) { inside = true; break; }
                }
                if (!inside) return 1.0;
                float minD = 1e6;
                for (int oi = 0; oi < 32; oi++)
                {
                    if ((float)oi >= _AshfoxSubOpeningCount) break;
                    float4 op = _AshfoxSubOpenings[oi];
                    minD = min(minD, max(length(wp - op.xyz) - op.w, 0.0));
                }
                return clamp(exp(-minD / 11.0), 0.03, 1.0);
            }

            float ashfoxCellHash(float2 c) { return frac(sin(dot(c, float2(127.1, 311.7))) * 43758.5453123); }
            float ashfoxSmoothNoise(float2 p)
            {
                float2 i = floor(p); float2 fr = frac(p);
                float2 u = fr * fr * (3.0 - 2.0 * fr);
                return lerp(lerp(ashfoxCellHash(i), ashfoxCellHash(i + float2(1.0, 0.0)), u.x), lerp(ashfoxCellHash(i + float2(0.0, 1.0)), ashfoxCellHash(i + float2(1.0, 1.0)), u.x), u.y);
            }

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
                float3 tView : TEXCOORD2;
                float vAshfoxMacroVal : TEXCOORD3;
                float vSkyAccess : TEXCOORD4;
                float camDist : TEXCOORD5;
                float4 vAshfoxAerial : TEXCOORD6;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv * _UvScale;
                o.uv1 = v.uv1;
                float3 worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = normalize(UnityObjectToWorldNormal(v.normal));
                float3 absN = abs(wn);
                float3 wt;
                float3 wb;
                if (absN.y >= absN.x && absN.y >= absN.z)
                {
                    wt = float3(1.0, 0.0, 0.0);
                    wb = float3(0.0, 0.0, 1.0);
                }
                else if (absN.x >= absN.z)
                {
                    wt = float3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0);
                    wb = float3(0.0, -1.0, 0.0);
                }
                else
                {
                    wt = float3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
                    wb = float3(0.0, -1.0, 0.0);
                }
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                float dist = length(camVec);
                o.camDist = dist;
                float3 wv = camVec / max(dist, 0.0001);
                o.tView = float3(dot(wv, wt), dot(wv, wb), max(abs(dot(wv, wn)), 0.25));
                float m24 = ashfoxSmoothNoise(worldPos.xz / max(_MacroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
                float m96 = ashfoxSmoothNoise(worldPos.xz / max(_MacroScales.y, 1.0) + float2(17.3, 9.1)) * 2.0 - 1.0;
                o.vAshfoxMacroVal = clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
                float skyAccess = ashfoxComputeSubSkyAccess(worldPos);
                o.vSkyAccess = skyAccess;

                float nearM = _AshfoxAerialNear > 0.5 ? _AshfoxAerialNear : 36.0;
                float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : 210.0;
                float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : 860.0;
                float fgClear = smoothstep(nearM, midM, dist);
                float farMix = smoothstep(midM, farM, dist);
                float fogDen = abs(unity_FogParams.x) * 0.8325546;
                float rayleighT = clamp(1.0 - exp(-max(dist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
                float3 midSteel = lerp(_AshfoxZenithColor.rgb * 1.12, lerp(float3(0.46, 0.62, 0.82), _AshfoxHorizonColor.rgb, 0.28), 0.54);
                float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), _AshfoxHorizonColor.rgb, 0.65), unity_FogColor.rgb, 0.42);
                float3 scatterCol = lerp(midSteel, farHaze, farMix);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float m = max(dot(-wv, sunDir), 0.0);
                float m2 = m * m;
                float m4 = m2 * m2;
                float m8 = m4 * m4;
                float m24 = m8 * m8 * m8;
                scatterCol += float3(1.0, 0.96, 0.88) * (m4 * 0.42 + m24 * 0.38) * 0.28 * farMix;
                float3 subShadow = float3(0.0024, 0.0034, 0.0056);
                float subMix = saturate(max(1.0 - skyAccess, _AshfoxCameraSubterranean * 0.85));
                scatterCol = lerp(scatterCol, subShadow, subMix);
                float fogFactor = unity_FogParams.x * dist;
                float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
                float subFog = subMix * smoothstep(8.0, 52.0, dist);
                o.vAshfoxAerial = float4(scatterCol, clamp(max(max(rayleighT, expFog), subFog), 0.0, 0.96));
                return o;
            }

            float2 ashfoxPomArrUv(float2 baseUv, float3 tView, float dist, float layer)
            {
                float fade = 1.0 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                if (_AshfoxPomEnable < 0.5 || fade <= 0.002) return baseUv;
                float layers = lerp(2.0, 3.0, 1.0 - saturate(abs(tView.z)));
                float layerDepth = 1.0 / layers;
                float curLayer = 0.0;
                float2 deltaUv = ((tView.xy / tView.z) * (_PomScale * fade)) / layers;
                float2 curUv = baseUv;
                float curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(curUv, layer), 0.0).a;
                for (int k = 0; k < 3; k++)
                {
                    if ((float)k >= layers || curLayer >= curH) break;
                    curUv -= deltaUv;
                    curLayer += layerDepth;
                    curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(curUv, layer), 0.0).a;
                }
                float2 prevUv = curUv + deltaUv;
                float afterH = curH - curLayer;
                float beforeH = (1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(prevUv, layer), 0.0).a) - (curLayer - layerDepth);
                float denom = beforeH - afterH;
                float w = saturate(-afterH / max(denom, 0.0001));
                return baseUv + clamp(lerp(curUv, prevUv, w) - baseUv, float2(-0.02, -0.02), float2(0.02, 0.02));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 255.0);
                float dist = i.camDist;
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                float2 sampleUv = (_AshfoxPomEnable > 0.5 && dist <= _PomFadeEnd) ? ashfoxPomArrUv(i.uv, i.tView, dist, layer) : i.uv;
                fixed4 col = _BaseArr.Sample(sampler_BaseArr, float3(sampleUv, layer));
                float4 ormh = _OrmhArr.Sample(sampler_OrmhArr, float3(sampleUv, layer));
                if (!farTier)
                {
                    float3 mapN = _NormArr.Sample(sampler_NormArr, float3(sampleUv, layer)).xyz * 2.0 - 1.0;
                    col.rgb *= saturate(0.85 + 0.15 * mapN.z);
                }
                float macro = i.vAshfoxMacroVal;
                float3 macroTint = lerp(float3(0.97, 0.99, 1.02), float3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
                float skyAo = tex2D(_AoLut, float2(i.uv1.x, 0.5)).r * lerp(1.0, ormh.r, 0.55);
                col.rgb *= (1.0 + 0.07 * macro) * macroTint * lerp(0.55, 1.0, skyAo) * i.vSkyAccess;
                col.rgb = lerp(col.rgb, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return col;
            }
            ENDHLSL
        }
        Pass
        {
            Name "ShadowCaster"
            Tags { "LightMode"="ShadowCaster" }
            HLSLPROGRAM
            #pragma vertex vertShadow
            #pragma fragment fragShadow
            #pragma target 4.5
            #pragma multi_compile_shadowcaster
            #pragma multi_compile_instancing
            #include "UnityCG.cginc"

            CBUFFER_START(UnityPerMaterial)
                float _PomScale;
                float _PomFadeStart;
                float _PomFadeEnd;
                float _UvScale;
                float4 _MacroScales;
            CBUFFER_END

            struct v2fShadow
            {
                V2F_SHADOW_CASTER;
            };

            v2fShadow vertShadow(appdata_base v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2fShadow o;
                TRANSFER_SHADOW_CASTER_NORMALOFFSET(o)
                return o;
            }

            float4 fragShadow(v2fShadow i) : SV_Target
            {
                SHADOW_CASTER_FRAGMENT(i)
            }
            ENDHLSL
        }
    }
}
