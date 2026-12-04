import { DEFAULT_ASHFOX_SETTINGS } from '../../settings';

/**
 * Unity URP/Built-in HLSL water shader (`Ashfox/WorldWater`) implementing all 6 AAA layers:
 * Beer-Lambert depth absorption, dual-phase flow-advected normals (`TEXCOORD1`), Schlick Fresnel + GGX
 * sun glint, shoreline contact foam, shallow underwater caustics, and voxel-block toggle (`_WaterMode`).
 */
export const CS_WORLD_WATER_SHADER = `Shader "Ashfox/WorldWater"
{
    Properties
    {
        _RippleMap ("Ripple Normal Map", 2D) = "bump" {}
        _WaterMode ("Style (0=Stylized, 1=Voxel)", Range(0, 1)) = ${DEFAULT_ASHFOX_SETTINGS.water.style === 'voxel_block' ? 1 : 0}
        _FlowSpeed ("Flow Speed", Range(0, 10)) = ${DEFAULT_ASHFOX_SETTINGS.water.flowSpeed}
        _Clarity ("Clarity", Range(0, 1)) = ${DEFAULT_ASHFOX_SETTINGS.water.clarity}
        _FoamStrength ("Foam Strength", Range(0, 2)) = ${DEFAULT_ASHFOX_SETTINGS.water.foamStrength}
        _CausticsStrength ("Caustics Strength", Range(0, 2)) = ${DEFAULT_ASHFOX_SETTINGS.water.causticsStrength}
        _ShallowColor ("Shallow Color", Color) = (0.14, 0.46, 0.38, 1)
        _DeepColor ("Deep Color", Color) = (0.015, 0.09, 0.19, 1)
        _SunDir ("Sun Direction", Vector) = (0.45, 0.78, -0.42, 0)
        _SunColor ("Sun Color", Color) = (1, 0.96, 0.88, 1)
        _SkyColor ("Sky Color", Color) = (0.36, 0.58, 0.83, 1)
        _HorizonColor ("Horizon Color", Color) = (0.78, 0.87, 0.96, 1)
        _HasDepthTex ("Use Camera Depth", Float) = 0
    }
    SubShader
    {
        Tags { "Queue"="Transparent" "RenderType"="Transparent" }
        Blend SrcAlpha OneMinusSrcAlpha
        ZWrite Off
        Cull Off

        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"

            sampler2D _RippleMap;
            sampler2D _CameraDepthTexture;
            float _WaterMode;
            float _FlowSpeed;
            float _Clarity;
            float _FoamStrength;
            float _CausticsStrength;
            float _AshfoxWaterTime;
            float4 _ShallowColor;
            float4 _DeepColor;
            float4 _SunDir;
            float4 _SunColor;
            float4 _SkyColor;
            float4 _HorizonColor;
            float _HasDepthTex;

            struct appdata
            {
                float4 vertex : POSITION;
                float3 normal : NORMAL;
                float2 uv0 : TEXCOORD0;
                float2 uv1 : TEXCOORD1;
            };

            struct v2f
            {
                float4 pos : SV_POSITION;
                float3 worldPos : TEXCOORD0;
                float3 worldNormal : TEXCOORD1;
                float2 uv : TEXCOORD2;
                float2 flow : TEXCOORD3;
                float4 screenPos : TEXCOORD4;
            };

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                o.worldNormal = normalize(UnityObjectToWorldNormal(v.normal));
                o.uv = v.uv0;
                o.flow = v.uv1;
                o.screenPos = ComputeScreenPos(o.pos);
                return o;
            }

            float3 sampleFlowNormal(float2 uvCoord, float2 flowVec, float t)
            {
                float speed = length(flowVec);
                float2 dir = speed > 0.05 ? flowVec / speed : float2(0, 0);
                float p0 = frac(t * 0.42);
                float p1 = frac(t * 0.42 + 0.5);
                float blend = abs(2.0 * p0 - 1.0);
                float2 uvA = speed > 0.05 ? uvCoord - dir * p0 : uvCoord + float2(t * 0.04, t * 0.025);
                float2 uvB = speed > 0.05 ? uvCoord - dir * p1 : uvCoord - float2(t * 0.032, -t * 0.038);
                float3 nA = UnpackNormal(tex2D(_RippleMap, uvA));
                float3 nB = UnpackNormal(tex2D(_RippleMap, uvB));
                float3 tn = normalize(lerp(nA, nB, blend));
                return normalize(float3(tn.x * 0.65, 1.0, tn.y * 0.65));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float voxel = step(0.5, _WaterMode);
                float flowT = _AshfoxWaterTime * _FlowSpeed;
                float t = voxel > 0.5 ? floor(flowT * 6.0) / 6.0 : flowT;
                float2 uvC = voxel > 0.5 ? (floor(i.uv * 128.0) + 0.5) / 128.0 : i.uv;
                float3 surfN = normalize(i.worldNormal);
                float isVert = 1.0 - abs(surfN.y);
                float3 N = normalize(lerp(sampleFlowNormal(uvC, i.flow, t), surfN, saturate(isVert * 0.85)));

                float depth = 2.0;
                if (_HasDepthTex > 0.5) {
                    float sceneZ = LinearEyeDepth(SAMPLE_DEPTH_TEXTURE_PROJ(_CameraDepthTexture, UNITY_PROJ_COORD(i.screenPos)));
                    depth = max(0.0, sceneZ - i.screenPos.w);
                }

                float3 absorption = exp(-depth * float3(0.42, 0.14, 0.07));
                float3 body = lerp(_DeepColor.rgb, _ShallowColor.rgb, absorption);

                float caustics = pow(saturate(0.5 + 0.25 * (sin(i.worldPos.x * 2.0 + t * 1.9) + cos(i.worldPos.z * 2.2 - t * 1.6))), 3.0);
                body += float3(0.18, 0.32, 0.28) * caustics * smoothstep(3.5, 0.15, depth) * (1.0 - isVert) * (_CausticsStrength / 0.45);

                float3 V = normalize(_WorldSpaceCameraPos - i.worldPos);
                float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.02), 5.0);
                float3 skyRefl = lerp(_HorizonColor.rgb, _SkyColor.rgb, pow(saturate(reflect(-V, N).y * 0.5 + 0.5), 0.7));
                float3 col = lerp(body, skyRefl, clamp(fresnel * 0.88, 0.04, 0.92));

                float3 L = normalize(_SunDir.xyz);
                float3 H = normalize(V + L);
                float r = voxel > 0.5 ? 0.16 : 0.085;
                float a2 = r * r;
                float nh = max(dot(N, H), 0.0);
                float denom = nh * nh * (a2 - 1.0) + 1.0;
                col += _SunColor.rgb * (a2 / max(3.14159 * denom * denom, 0.0005)) * max(dot(N, L), 0.0) * 0.28;

                float shoreWave = 0.5 + 0.5 * sin(depth * 14.0 - t * 2.6);
                float shoreFoam = (1.0 - smoothstep(0.0, 0.65, depth)) * smoothstep(0.32, 0.75, shoreWave);
                float foam = saturate(max(shoreFoam, isVert * 0.75) * (_FoamStrength / 0.65));
                if (voxel > 0.5) foam = step(0.45, foam) * 0.85;
                col = lerp(col, float3(0.92, 0.96, 1.0), foam * 0.82);

                float baseAlpha = clamp(lerp(0.52, 0.95, 1.0 - absorption.r) + (0.7 - _Clarity) * 0.3, 0.25, 0.96);
                float alpha = max(baseAlpha, foam * 0.92);
                return fixed4(col, alpha);
            }
            ENDHLSL
        }
    }
}
`;
