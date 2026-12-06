Shader "Ashfox/WorldFoliageMask"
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
            float4 _AshfoxSunDir;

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
                float3 worldPos : TEXCOORD2;
                float3 worldNorm : TEXCOORD3;
            };

            v2f vert(appdata v)
            {
                UNITY_SETUP_INSTANCE_ID(v);
                v2f o;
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
                o.worldPos = mul(unity_ObjectToWorld, float4(v.vertex.xyz, 1.0)).xyz;
                o.worldNorm = normalize(mul((float3x3)unity_ObjectToWorld, v.normal));
                return o;
            }

            fixed4 frag(v2f i) : SV_Target
            {
                fixed4 col = tex2D(_MainTex, i.uv) * i.color;
                clip(col.a - _Cutoff);
                float3 sunDir = length(_AshfoxSunDir.xyz) > 0.001 ? normalize(_AshfoxSunDir.xyz) : normalize(float3(0.45, 0.78, -0.42));
                float3 viewDirW = normalize(_WorldSpaceCameraPos - i.worldPos);
                float3 n = normalize(i.worldNorm);
                float ndl = saturate(dot(n, sunDir) * 0.5 + 0.5);
                float hemiUp = 0.5 + 0.5 * n.y;
                float3 sssHalf = normalize(sunDir + n * 0.45);
                float backDot = pow(saturate(dot(viewDirW, -sssHalf)), 2.2);
                float dayFade = max(0.15, saturate(sunDir.y * 1.5 + 0.35));
                float3 sssTint = float3(0.58, 0.74, 0.24);
                float3 lit = col.rgb * (lerp(float3(0.46, 0.54, 0.48), float3(1.05, 1.02, 0.94), ndl) + (lerp(float3(0.04, 0.06, 0.04), float3(0.10, 0.14, 0.06), hemiUp) + sssTint * (backDot * 0.45)) * dayFade);
                return fixed4(lit, col.a);
            }
            ENDHLSL
        }
    }
}
