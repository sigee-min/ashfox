Shader "Ashfox/WorldLeafBlock"
{
    Properties
    {
        _MainTex ("Albedo (RGB)", 2D) = "white" {}
        _BumpMap ("Normal Map", 2D) = "bump" {}
        _BumpScale ("Normal Scale", Float) = 1.0
        _MetallicGlossMap ("Metallic (R) Smoothness (A)", 2D) = "white" {}
        _Glossiness ("Smoothness", Range(0, 1)) = 0.25
        _Metallic ("Metallic", Range(0, 1)) = 0.0
        _Color ("Tint", Color) = (1,1,1,1)
        _FloraTime ("Flora Time", Float) = 0
        _FloraAmp ("Flora Amp", Float) = 0.10
        _FloraFreq ("Flora Freq", Float) = 1.15
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" }
        LOD 200
        CGPROGRAM
        #pragma surface surf Standard fullforwardshadows addshadow vertex:vert
        #pragma target 3.0
        #pragma multi_compile_instancing

        sampler2D _MainTex;
        sampler2D _BumpMap;
        sampler2D _MetallicGlossMap;
        half _BumpScale;
        half _Glossiness;
        half _Metallic;
        fixed4 _Color;
        float _FloraTime;
        float _FloraAmp;
        float _FloraFreq;

        struct Input
        {
            float2 uv_MainTex;
            float2 uv_BumpMap;
            fixed4 color : COLOR;
        };

        void vert(inout appdata_full v)
        {
            UNITY_SETUP_INSTANCE_ID(v);
            float tSway = v.texcoord1.y;
            if (tSway > 0.0)
            {
                float hPacked = floor(v.texcoord1.x);
                float phase01 = v.texcoord1.x - hPacked;
                float bladeH = max(0.15, hPacked * 0.015625);
                float4x4 floraM = unity_ObjectToWorld;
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
        }

        void surf(Input IN, inout SurfaceOutputStandard o)
        {
            fixed4 albedo = tex2D(_MainTex, IN.uv_MainTex) * _Color * IN.color;
            fixed4 mg = tex2D(_MetallicGlossMap, IN.uv_MainTex);
            o.Albedo = albedo.rgb;
            o.Normal = UnpackScaleNormal(tex2D(_BumpMap, IN.uv_BumpMap), _BumpScale);
            o.Metallic = mg.r * _Metallic;
            o.Smoothness = mg.a * _Glossiness;
            o.Alpha = 1.0;
        }
        ENDCG
    }
    Fallback "Standard"
}
