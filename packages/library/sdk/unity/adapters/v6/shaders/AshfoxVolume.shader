Shader "Hidden/Ashfox/Volume"
{
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" }
        ZWrite Off ZTest Always Cull Off
        Pass
        {
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex Fullscreen
            #pragma fragment March
            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Lighting.hlsl"
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl"
            // @ashfox:generated-start volume
            // Generated from packages/library/sdk/shader-core/volume.core.glsl (hlsl); do not edit.
            static const int ranks[64] = { 2,38,20,9,41,5,48,19,32,11,57,50,18,55,15,62,53,43,26,1,34,27,39,8,21,13,37,63,45,6,51,30,47,58,7,22,12,23,60,0,35,25,42,54,49,31,40,17,52,14,4,33,16,3,56,10,29,59,46,28,61,36,24,44 };

            float ashfoxVolumeHaloIntegral(float3 toLight, float3 ray, float len, float radius) {
              float abscissa = dot(ray, toLight);
              float b2 = max(0.0, dot(toLight, toLight) - abscissa * abscissa);
              float r2 = radius * radius;
              if (b2 >= r2) { return 0.0; }
              float extent = sqrt(r2 - b2);
              float start = max(0.0, abscissa - extent);
              float end = min(len, abscissa + extent);
              if (start >= end) { return 0.0; }
              // Integrate the softened inverse-square field, subtracting its value at range.
              float core2 = max(0.04, r2 * 0.0025);
              float invB = rsqrt(b2 + core2);
              float integral = (atan((end - abscissa) * invB) - atan((start - abscissa) * invB)) * invB;
              return max(0.0, integral - (end - start) / (r2 + core2));
            }

            // One height-fog march step. Return scattered energy and remaining transmission.
            float2 ashfoxVolumeStep(float maxTau, float logDensity, float transmission, float visibility) {
              float tau = maxTau * exp2(min(0.0, logDensity));
              float opacity = tau / (1.0 + 0.5 * tau);
              return float2(transmission * opacity * visibility, transmission * (1.0 - opacity));
            }

            float ashfoxVolumeSolidAngle() {
              return 12.566371;
            }

            float ashfoxVolumePhase(float g, float alignment) {
              float phaseBase = 1.0 + g * g - 2.0 * g * alignment;
              return (1.0 - g * g) * rsqrt(phaseBase) / (ashfoxVolumeSolidAngle() * phaseBase);
            }

            float ashfoxVolumeJitter(int2 pixel, float phase) {
              int rank = ranks[(pixel.y % 8) * 8 + pixel.x % 8];
              float noise = float(rank * 4 + 2) / 255.0;
              return 0.08 + 0.84 * noise + 0.12 * (frac(noise + phase) - 0.5);
            }

            float ashfoxVolumeHaloWeight(float integral, float density, float3 offset) {
              return integral * density * exp(-density * length(offset));
            }

            // Above ten density halvings less than 1/1024 of the ground density remains.
            float ashfoxVolumeClipFog(inout float3 p, float3 ray, float len, float4 height, float falloff) {
              float cutoff = 6.931472;
              float h = dot(height, float4(p, 1.0)) * falloff;
              float slope = dot(height.xyz, ray) * falloff;
              float endHeight = h + slope * len;
              if (min(h, endHeight) >= cutoff) { return 0.0; }
              if (max(h, endHeight) <= cutoff) { return len; }
              float crossing = (cutoff - h) / slope;
              if (slope > 0.0) { return crossing; }
              p += ray * crossing;
              return len - crossing;
            }

            // Initial log2 density and step, plus the capped optical depth per step.
            float3 ashfoxVolumeProfile(float3 p, float3 delta, float4 height, float falloff, float opticalDepth) {
              float scale = -1.442695 * falloff;
              float2 profile = float2(dot(height, float4(p, 1.0)), dot(height.xyz, delta)) * scale;
              return float3(profile, min(opticalDepth, 2.0));
            }
            // @ashfox:generated-end volume
            #define MAX_HALOS @HALOS@
            float4 _HaloPositions[MAX_HALOS], _HaloColors[MAX_HALOS], _Fog;
            int _Steps, _HaloCount;
            float _Jitter;
            struct Screen { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; };
            Screen Fullscreen(uint id : SV_VertexID)
            {
                Screen o;
                o.pos = GetFullScreenTriangleVertexPosition(id);
                o.uv = GetFullScreenTriangleTexCoord(id);
                return o;
            }
            half4 March(Screen input) : SV_Target
            {
                float depth = SampleSceneDepth(input.uv);
                #if !UNITY_REVERSED_Z
                    depth = lerp(UNITY_NEAR_CLIP_VALUE, 1, depth);
                #endif
                float3 eye = GetCameraPositionWS();
                float3 path = ComputeWorldSpacePosition(input.uv, depth, UNITY_MATRIX_I_VP) - eye;
                float3 ray = normalize(path);
                float len = min(length(path), _Fog.w);
                float stride = len / _Steps;
                float offset = frac(dot(input.pos.xy, float2(0.75487766, 0.56984029)) + _Jitter);
                float2 sum = float2(0, 1);
                [loop] for (int i = 0; i < _Steps; i++)
                {
                    float3 p = eye + ray * ((i + offset) * stride);
                    float visible = MainLightRealtimeShadow(TransformWorldToShadowCoord(p));
                    float2 stepResult = ashfoxVolumeStep(stride * _Fog.x, -p.y * _Fog.y, sum.y, visible);
                    sum = float2(sum.x + stepResult.x, stepResult.y);
                }
                Light sun = GetMainLight();
                float3 color = sun.color * ashfoxVolumePhase(_Fog.z, dot(ray, sun.direction)) * sum.x;
                for (int j = 0; j < _HaloCount; j++)
                {
                    float4 lamp = _HaloPositions[j];
                    color += _HaloColors[j].rgb * _Fog.x * ashfoxVolumeHaloIntegral(lamp.xyz - eye, ray, len, lamp.w);
                }
                return half4(color, 1);
            }
            ENDHLSL
        }
        Pass
        {
            Blend One One
            ColorMask RGB
            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment FragBlit
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "Packages/com.unity.render-pipelines.core/Runtime/Utilities/Blit.hlsl"
            half4 FragBlit(Varyings input) : SV_Target
            {
                return SAMPLE_TEXTURE2D_X(_BlitTexture, sampler_LinearClamp, input.texcoord);
            }
            ENDHLSL
        }
    }
}
