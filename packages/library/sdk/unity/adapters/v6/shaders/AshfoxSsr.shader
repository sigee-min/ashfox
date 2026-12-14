Shader "Hidden/Ashfox/Ssr"
{
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" }
        ZWrite Off ZTest Always Cull Off
        HLSLINCLUDE
        #pragma target 4.5
        #pragma vertex Vert
        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
        #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl"
        #include "Packages/com.unity.render-pipelines.core/Runtime/Utilities/Blit.hlsl"
        TEXTURE2D_X_FLOAT(_SurfaceDepth);
        TEXTURE2D_X(_Receivers);
        float4 _TraceLimits;
        int _Top;
        // @ashfox:hiz-fetch

        float ordered(float z)
        {
            #if UNITY_REVERSED_Z
            return 1.0 - z;
            #else
            return z;
            #endif
        }

        float surfaceDepth(float2 uv)
        {
            return ordered(SAMPLE_TEXTURE2D_X_LOD(_SurfaceDepth, sampler_PointClamp, uv, 0).r);
        }

        float sceneDepth(float2 uv)
        {
            return min(ordered(SampleSceneDepth(uv)), surfaceDepth(uv));
        }

        float3 viewPoint(float3 p)
        {
            float z = ordered(p.z);
            #if !UNITY_REVERSED_Z
            z = lerp(UNITY_NEAR_CLIP_VALUE, 1.0, z);
            #endif
            float4 h = mul(UNITY_MATRIX_I_P, ComputeClipSpacePosition(p.xy, z));
            return h.xyz / h.w;
        }

        float3 projectPoint(float3 p)
        {
            float4 h = mul(UNITY_MATRIX_P, float4(p, 1.0));
            float3 ndc = h.xyz / h.w;
            #if UNITY_UV_STARTS_AT_TOP
            ndc.y = -ndc.y;
            #endif
            #if !UNITY_REVERSED_Z
            ndc.z = (ndc.z - UNITY_NEAR_CLIP_VALUE) / (1.0 - UNITY_NEAR_CLIP_VALUE);
            #endif
            return float3(ndc.xy * 0.5 + 0.5, ordered(ndc.z));
        }

        float4 receiver(float2 uv)
        {
            float4 r = SAMPLE_TEXTURE2D_X_LOD(_Receivers, sampler_PointClamp, uv, 0);
            return surfaceDepth(uv) <= ordered(SampleSceneDepth(uv)) ? r : 0;
        }

        float3 viewNormal(float2 uv, float3 hit)
        {
            float3 n = receiver(uv).xyz;
            if (dot(n,n) > 0.5) return normalize(mul((float3x3)UNITY_MATRIX_V, n));
            float2 dx = uv + float2(1.0 / _TraceLimits.x, 0);
            float2 dy = uv + float2(0, 1.0 / _TraceLimits.y);
            float3 a = viewPoint(float3(dx, sceneDepth(dx))) - hit;
            float3 b = viewPoint(float3(dy, sceneDepth(dy))) - hit;
            float3 normal = cross(a,b);
            return normal * (normal.z < 0 ? -1 : 1) * rsqrt(max(dot(normal, normal), 1e-12));
        }

        float3 sceneColor(float2 uv)
        {
            return SAMPLE_TEXTURE2D_X_LOD(_BlitTexture, sampler_LinearClamp, uv, 0).rgb;
        }

        // @ashfox:generated-start ssr
        // Generated from packages/library/sdk/shader-core/ssr.core.glsl (hlsl); do not edit.
        // @section receiver
        float ashfoxSsrReceiverWeight(float roughness, float upFacing) {
          return (1.0 - smoothstep(0.08, 0.48, roughness)) * smoothstep(0.0, 0.65, upFacing);
        }

        // @section math
        float3 ashfoxSsrViewRay(float3 p, float projectionW) {
          if (projectionW > 0.5) { return float3(0.0, 0.0, -1.0); }
          return normalize(p);
        }

        float3 ashfoxSsrOrigin(float3 p, float3 n) {
          return p + n * max(0.015, -p.z * 0.0005);
        }

        float ashfoxSsrFresnel(float cosine) {
          float f = 1.0 - clamp(cosine, 0.0, 1.0);
          return 0.04 + 0.96 * f * f * f * f * f;
        }

        // Parametric distance to the next projected cell boundary, including a subpixel nudge.
        float ashfoxSsrStep(float2 pixel, float2 perPixel, float2 forward, float cellSize) {
          float2 boundary = (floor(pixel / cellSize) + forward) * cellSize;
          float2 distanceToEdge = (abs(boundary - pixel) + 0.001 * cellSize) * perPixel;
          return min(distanceToEdge.x, distanceToEdge.y);
        }

        float2 ashfoxSsrRefine(float2 interval, float difference) {
          float mid = (interval.x + interval.y) * 0.5;
          if (difference >= 0.0) { return float2(interval.x, mid); }
          return float2(mid, interval.y);
        }

        float ashfoxSsrThickness(float depth) {
          return max(0.08, depth * 0.012);
        }

        float ashfoxSsrConfidence(float2 uv, float dz, float depth, float facing) {
          float2 edge = min(uv, 1.0 - uv);
          float thickness = ashfoxSsrThickness(depth);
          return smoothstep(0.0, 0.16, min(edge.x, edge.y))
            * (1.0 - smoothstep(0.0, thickness, abs(dz)))
            * smoothstep(0.0, 0.25, facing);
        }

        // @section trace
        // Adapters supply projection, depth hierarchy, normal and radiance access.
        float4 refineHit(float3 start, float3 delta, float2 interval, float3 direction, int refine) {
          for (int i = 0; i < refine; i++) {
            float3 p = start + delta * ((interval.x + interval.y) * 0.5);
            interval = ashfoxSsrRefine(interval, p.z - sceneDepth(p.xy));
          }
          float3 p = start + delta * interval.y;
          float hitZ = sceneDepth(p.xy);
          if (hitZ >= 1.0) { return ((float4)(0.0)); }
          float3 hit = viewPoint(float3(p.xy, hitZ));
          float dz = hit.z - viewPoint(p).z;
          if (abs(dz) > ashfoxSsrThickness(-hit.z)) { return ((float4)(0.0)); }
          float facing = dot(-direction, viewNormal(p.xy, hit));
          float confidence = ashfoxSsrConfidence(p.xy, dz, -hit.z, facing);
          return float4(sceneColor(p.xy), confidence);
        }

        float4 traceRay(float3 origin, float3 direction, float2 size, int top, int iterations, int refine) {
          float3 start = projectPoint(origin);
          float reach = direction.z > 0.0 ? min(200.0, -0.98 * origin.z / direction.z) : 200.0;
          float3 delta = projectPoint(origin + direction * reach) - start;
          float2 pixel = start.xy * size;
          float2 pixelDelta = delta.xy * size;
          float2 perPixel = 1.0 / max(abs(pixelDelta), ((float2)(0.000001)));
          float2 forward = step(((float2)(0.0)), pixelDelta);
          float zExit = abs(step(0.0, delta.z) - start.z) / max(abs(delta.z), 0.000001);
          float t = min(perPixel.x, perPixel.y) * 2.0;
          float3 first = float3(pixel, start.z) + t * float3(pixelDelta, delta.z);
          if (any(first < ((float3)(0.0))) || any(first > float3(size, 1.0))) { return ((float4)(0.0)); }
          float2 exits = abs(forward * size - pixel) * perPixel;
          float end = min(min(1.0, zExit), min(exits.x, exits.y));
          int level = min(top, 1);
          float nextT = t;
          bool found = false;
          for (int i = 0; i < iterations && t < end; ++i) {
            float2 p = pixel + t * pixelDelta;
            int2 cell = min(int2(p), int2(size) - 1) >> (level + 1);
            nextT = min(end, t + ashfoxSsrStep(p, perPixel, forward, float(2 << level)));
            float nearest = fetchCell(level, cell);
            if (start.z + delta.z * (delta.z > 0.0 ? nextT : t) >= nearest) {
              if (level == 0) { found = true; break; }
              --level;
            } else {
              t = nextT;
              level = min(level + 1, top);
            }
          }
          return found ? refineHit(start, delta, float2(t, nextT), direction, refine) : ((float4)(0.0));
        }
        // @ashfox:generated-end ssr

        float reduceDepth(Varyings i, bool first)
        {
            uint w, h;
            _BlitTexture.GetDimensions(w, h);
            int2 base = int2(i.positionCS.xy) * 2;
            float z = 1.0;
            [unroll] for (int k = 0; k < 4; ++k)
            {
                int2 pixel = min(base + int2(k & 1, k >> 1), int2(w, h) - 1);
                float d = LOAD_TEXTURE2D_X(_BlitTexture, pixel).r;
                if (first) d = min(ordered(d), ordered(LOAD_TEXTURE2D_X(_SurfaceDepth, pixel).r));
                z = min(z, d);
            }
            return z;
        }
        float initial(Varyings i) : SV_Target { return reduceDepth(i, true); }
        float reduce(Varyings i) : SV_Target { return reduceDepth(i, false); }

        float4 trace(Varyings i) : SV_Target
        {
            float2 uv = i.texcoord;
            float4 r = receiver(uv);
            float z = sceneDepth(uv);
            if (r.a <= 0 || z >= 1) return 0;
            float3 p = viewPoint(float3(uv,z));
            float3 n = normalize(mul((float3x3)UNITY_MATRIX_V, r.xyz));
            float3 v = ashfoxSsrViewRay(p, unity_OrthoParams.w);
            float4 hit = traceRay(ashfoxSsrOrigin(p,n), reflect(v,n), _TraceLimits.xy,
                _Top, (int)_TraceLimits.z, (int)_TraceLimits.w);
            return float4(hit.rgb * hit.a * ashfoxSsrFresnel(dot(-v,n)), -p.z);
        }

        float4 bilateral(Varyings i) : SV_Target
        {
            float2 uv = i.texcoord;
            float weight = receiver(uv).a;
            if (weight <= 0) return 0;
            float depth = -viewPoint(float3(uv,sceneDepth(uv))).z;
            float4 filtered = SAMPLE_TEXTURE2D_X_LOD(_BlitTexture, sampler_LinearClamp, uv, 0);
            if (abs(filtered.a - depth) < max(0.004, depth * 0.002)) return float4(filtered.rgb * weight, 0);
            uint width, height;
            _BlitTexture.GetDimensions(width, height);
            int2 size = int2(width, height);
            float2 pos = uv * size - 0.5;
            float3 sum = 0;
            float total = 0;
            [unroll] for (int k = 0; k < 4; ++k)
            {
                int2 offset = int2(k & 1, k >> 1);
                int2 at = clamp(int2(floor(pos)) + offset, 0, size - 1);
                float4 tap = LOAD_TEXTURE2D_X(_BlitTexture, at);
                float2 w = 1.0 - abs(offset - frac(pos));
                float gain = w.x * w.y * exp2(-abs(tap.a - depth) * 80.0 / max(1.0, depth));
                sum += tap.rgb * gain;
                total += gain;
            }
            return float4(sum * weight / max(total, 0.0001), 0);
        }
        ENDHLSL
        Pass
        {
            HLSLPROGRAM
            #pragma fragment initial
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment reduce
            ENDHLSL
        }
        Pass
        {
            HLSLPROGRAM
            #pragma fragment trace
            ENDHLSL
        }
        Pass
        {
            Blend One One
            ColorMask RGB
            HLSLPROGRAM
            #pragma fragment bilateral
            ENDHLSL
        }
    }
}
