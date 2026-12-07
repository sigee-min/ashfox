Shader "Ashfox/WorldFoliageMask"
{
    Properties
    {
        _MainTex ("Albedo (RGB) Alpha (A)", 2D) = "white" {}
        _Color ("Tint", Color) = (1,1,1,1)
        _Cutoff ("Alpha Cutoff", Range(0, 1)) = 0.5
        _FloraAmp ("Flora Amp", Float) = 0.09
        _FloraFreq ("Flora Freq", Float) = 1.45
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

            CBUFFER_START(UnityPerMaterial)
                float4 _MainTex_ST;
                fixed4 _Color;
                float _Cutoff;
                float _FloraAmp;
                float _FloraFreq;
            CBUFFER_END

            float _AshfoxFloraTime;
            float4 _AshfoxSunDir;
            float4 _AshfoxZenithColor;
            float4 _AshfoxHorizonColor;
            float _AshfoxAerialNear;
            float _AshfoxAerialMid;
            float _AshfoxAerialFar;
            float _AshfoxCameraSubterranean;
            float _AshfoxSubOpeningCount;
            float4 _AshfoxSubOpenings[32];
            float _AshfoxSubZoneCount;
            float4 _AshfoxSubZonesXZ[16];
            float4 _AshfoxSubZonesY[16];

            float ashfoxFloraSkyAccess(float3 wp)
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
                float3 worldNorm : TEXCOORD2;
                float3 vViewDir : TEXCOORD3;
                float vFloraFade : TEXCOORD4;
                float4 vAshfoxAerial : TEXCOORD5;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
                float3 baseWorld = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                float camDist = length(_WorldSpaceCameraPos - baseWorld);
                float floraCollapse = 1.0 - smoothstep(95.0, 130.0, camDist);
                o.vFloraFade = floraCollapse;
                float tSway = v.uv1.y;
                if (tSway > 0.0)
                {
                    float hPacked = floor(v.uv1.x);
                    float phase01 = v.uv1.x - hPacked;
                    float bladeH = max(0.15, hPacked * 0.015625);
                    float4x4 floraM = UNITY_MATRIX_M;
                    float instPhase = frac(floraM._m03 * 0.11 + floraM._m23 * 0.08);
                    float rootPhase = frac(phase01 + instPhase) * 6.2831853;
                    float tWind = _AshfoxFloraTime * _FloraFreq;
                    float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
                    float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
                    float bendW = tSway * tSway * floraCollapse;
                    float yArm = bladeH * tSway;
                    float2 rawDisp = (float2(0.82, 0.57) * gust + float2(-0.57, 0.82) * flutter) * (_FloraAmp * bladeH * bendW);
                    float maxHoriz = 0.34 * yArm * floraCollapse;
                    float rawLen = length(rawDisp);
                    float2 dispXZ = rawDisp * (maxHoriz / max(maxHoriz + rawLen, 1e-6)) * floraCollapse;
                    float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm * floraCollapse * floraCollapse - dot(dispXZ, dispXZ)));
                    float3 worldDisp = float3(dispXZ.x, dyWorld, dispXZ.y);
                    float3 c0 = float3(floraM._m00, floraM._m10, floraM._m20);
                    float3 c1 = float3(floraM._m01, floraM._m11, floraM._m21);
                    float3 c2 = float3(floraM._m02, floraM._m12, floraM._m22);
                    v.vertex.xyz += float3(
                        dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
                        dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
                        dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
                    );
                }
                o.pos = UnityObjectToClipPos(float4(v.vertex.xyz, 1.0));
                o.uv = TRANSFORM_TEX(v.uv, _MainTex);
                o.color = v.color * _Color;
                o.vNorm = normalize(mul((float3x3)UNITY_MATRIX_IT_MV, v.normal));
                float3 worldPos = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                o.worldNorm = normalize(mul((float3x3)unity_ObjectToWorld, v.normal));
                float3 camVec = _WorldSpaceCameraPos - worldPos;
                float aerialDist = length(camVec);
                float3 viewDir = camVec / max(aerialDist, 0.0001);
                o.vViewDir = viewDir;

                float nearM = _AshfoxAerialNear > 0.5 ? _AshfoxAerialNear : 36.0;
                float midM = _AshfoxAerialMid > 0.5 ? _AshfoxAerialMid : 210.0;
                float farM = _AshfoxAerialFar > 0.5 ? _AshfoxAerialFar : 860.0;
                float fgClear = smoothstep(nearM, midM, aerialDist);
                float farMix = smoothstep(midM, farM, aerialDist);
                float fogDen = abs(unity_FogParams.x) * 0.8325546;
                float rayleighT = clamp(1.0 - exp(-max(aerialDist - nearM, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
                float3 midSteel = lerp(_AshfoxZenithColor.rgb * 1.12, lerp(float3(0.46, 0.62, 0.82), _AshfoxHorizonColor.rgb, 0.28), 0.54);
                float3 farHaze = lerp(lerp(float3(0.58, 0.74, 0.92), _AshfoxHorizonColor.rgb, 0.65), unity_FogColor.rgb, 0.42);
                float3 scatterCol = lerp(midSteel, farHaze, farMix);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float m = max(dot(-viewDir, sunDir), 0.0);
                float m2 = m * m;
                float m4 = m2 * m2;
                float m8 = m4 * m4;
                float m24 = m8 * m8 * m8;
                scatterCol += float3(1.0, 0.96, 0.88) * (m4 * 0.42 + m24 * 0.38) * 0.28 * farMix;
                float skyAccess = ashfoxFloraSkyAccess(worldPos);
                float3 subShadow = float3(0.0024, 0.0034, 0.0056);
                float subMix = saturate(max(1.0 - skyAccess, _AshfoxCameraSubterranean * 0.85));
                scatterCol = lerp(scatterCol, subShadow, subMix);
                float fogFactor = unity_FogParams.x * aerialDist;
                float expFog = 1.0 - exp2(-(fogFactor * fogFactor));
                o.vAshfoxAerial = float4(scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
                return o;
            }

            fixed4 frag(v2f i) : SV_Target
            {
                if (i.vFloraFade <= 0.002) discard;
                fixed4 col = tex2D(_MainTex, i.uv) * i.color;
                clip(col.a - _Cutoff);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 viewDirW = normalize(i.vViewDir);
                float3 n = normalize(i.worldNorm);
                float ndl = saturate(dot(n, sunDir) * 0.5 + 0.5);
                float hemiUp = 0.5 + 0.5 * n.y;
                float3 sssHalf = normalize(sunDir + n * 0.45);
                float sssRaw = saturate(dot(viewDirW, -sssHalf));
                float backDot = sssRaw * sssRaw;
                float dayFade = max(0.15, saturate(sunDir.y * 1.5 + 0.35));
                float3 sssTint = float3(0.58, 0.74, 0.24);
                float3 lit = col.rgb * (lerp(float3(0.46, 0.54, 0.48), float3(1.05, 1.02, 0.94), ndl) + (lerp(float3(0.04, 0.06, 0.04), float3(0.10, 0.14, 0.06), hemiUp) + sssTint * (backDot * 0.45)) * dayFade);
                lit = lerp(lit, i.vAshfoxAerial.rgb, i.vAshfoxAerial.a);
                return fixed4(lit, col.a);
            }
            ENDHLSL
        }
    }
}
