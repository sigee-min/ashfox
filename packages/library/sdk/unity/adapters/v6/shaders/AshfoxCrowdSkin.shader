Shader "Ashfox/CrowdBatLit"
{
  Properties
  {
    _Color ("Color", Color) = (1,1,1,1)
    _MainTex ("Albedo", 2D) = "white" {}
    _Cutoff ("Alpha Cutoff", Range(0, 1)) = 0.5
    _AshfoxBatTex ("BAT", 2D) = "black" {}
  }
  SubShader
  {
    Tags { "RenderType"="TransparentCutout" "Queue"="AlphaTest" }
    Pass
    {
      CGPROGRAM
      #pragma target 3.5
      #pragma vertex vert
      #pragma fragment frag
      #pragma multi_compile_instancing
      #include "UnityCG.cginc"
      // @ashfox:tuning
      sampler2D _MainTex;
      sampler2D _AshfoxBatTex;
      CBUFFER_START(UnityPerMaterial)
        float4 _MainTex_ST;
        float4 _Color;
        float _Cutoff;
        float4 _AshfoxBatTex_TexelSize;
      CBUFFER_END
      float _AshfoxBatTime; float4 _AshfoxBatNormScale = float4(1,1,1,0);
      float _AshfoxHasSkyExposure;
      float uAshfoxRainIntensity;
      float uAshfoxSurfaceWetness;
      float uAshfoxPuddleCoverage;
      float uAshfoxRippleTime;
      // @ashfox:generated-start noise
      // Generated from packages/library/sdk/shader-core/noise.core.glsl (hlsl); do not edit.
      // Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
      float ashfoxHash21(float2 p) {
        float3 p3 = frac(p.xyx * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return frac((p3.x + p3.y) * p3.z);
      }

      float ashfoxValueNoise(float2 p) {
        float2 i = floor(p);
        float2 f = frac(p);
        float2 u = f * f * (3.0 - 2.0 * f);
        float a = ashfoxHash21(i);
        float b = ashfoxHash21(i + float2(1.0, 0.0));
        float c = ashfoxHash21(i + float2(0.0, 1.0));
        float d = ashfoxHash21(i + float2(1.0, 1.0));
        return lerp(lerp(a, b, u.x), lerp(c, d, u.x), u.y);
      }

      float ashfoxFbm2(float2 p, float gain) {
        float2 q = p;
        float sum = 0.0;
        float amp = 0.5;
        for (int i = 0; i < 5; i++) {
          sum += amp * ashfoxValueNoise(q);
          q = q * 2.02 + float2(17.0, 9.2);
          amp *= gain;
        }
        return sum;
      }
      // @ashfox:generated-end noise
      // @ashfox:generated-start wetness
      // Generated from packages/library/sdk/shader-core/wetness.core.glsl (hlsl); do not edit.
      // Global rain wetness PBR; requires noise.
      // Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
      float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
        if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
          return 0.0;
        }
        return saturate(surfaceWetness) * smoothstep(dryCutoff, 1.0, skyExposure);
      }

      float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
        if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
          return 0.0;
        }
        float level = smoothstep(0.85, 0.97, upFacing);
        float threshold = 1.0 - puddleCoverage;
        return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
      }

      float2 ashfoxWetRingLayerGrad(float2 worldXZ, float t, float scale, float speed, float freq) {
        float2 uv = worldXZ * scale;
        float2 cell = floor(uv);
        float2 local = frac(uv);
        float2 grad = float2(0.0, 0.0);
        for (int dy = -1; dy <= 1; dy++) {
          for (int dx = -1; dx <= 1; dx++) {
            float2 offset = float2(float(dx), float(dy));
            float2 id = cell + offset;
            float h0 = ashfoxHash21(id);
            float h1 = ashfoxHash21(id + float2(17.13, 31.7));
            float h2 = ashfoxHash21(id + float2(43.9, 11.4));
            float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
            float age = frac(cycle);
            float dropSeed = floor(cycle);
            float2 center = offset + float2(
              0.2 + 0.6 * ashfoxHash21(id + float2(dropSeed * 3.17, 1.3)),
              0.2 + 0.6 * ashfoxHash21(id + float2(7.7, 19.3 + dropSeed * 5.23))
            );
            float2 delta = local - center;
            float dist = length(delta);
            // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
            // guaranteeing C1 continuity across tile and chunk boundaries.
            float radius = age * 0.72;
            float band = dist - radius;
            float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
            float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
            radialEnv *= radialEnv;
            float centerFade = smoothstep(0.0, 0.06, dist);
            float2 radialDir = delta / max(dist, 0.001);
            float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
            grad += radialDir * (sin(band * freq) * amp);
          }
        }
        return grad;
      }

      float3 ashfoxWetRippleNormal(float2 worldXZ, float time, float rainIntensity, float2 frequencySpeed) {
        float rain = saturate(rainIntensity);
        if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
          return float3(0.0, 1.0, 0.0);
        }
        float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
        float speed = frequencySpeed.y * 0.65;
        float2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
          + ashfoxWetRingLayerGrad(worldXZ + float2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
        float amp = rain * 0.22;
        return normalize(float3(grad.x * amp, 1.0, grad.y * amp));
      }

      // Shared pooled-film world normal starting from flattened (0, 1, 0),
      // filtered smoothly by world-space pixel footprint so distant films stay calm.
      float3 ashfoxWetPoolNormal(float2 worldXZ, float time, float rainIntensity, float2 frequencySpeed, float footprint) {
        float rain = saturate(rainIntensity);
        if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
          return float3(0.0, 1.0, 0.0);
        }
        float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
        if (filterFade <= 0.001) {
          return float3(0.0, 1.0, 0.0);
        }
        float3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
        return normalize(lerp(float3(0.0, 1.0, 0.0), ripN, ((float3)(saturate(rain * 0.65 * filterFade)))));
      }

      float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
        float vertical = 1.0 - saturate(abs(upFacing));
        return wetMask * vertical * viewFresnel * gain;
      }

      float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
        if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
          return 0.0;
        }
        float shoreH = worldY - localWaterY;
        if (shoreH < -0.05 || shoreH > 0.35) {
          return 0.0;
        }
        float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
        float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
        return saturate(shoreProximity) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
      }

      void ashfoxApplyWetnessPbr(inout float3 albedo, inout float roughness, inout float3 normal, float wetMask, float puddleMask, float porosity, float4 darkenDropMinFlatten) {
        if (wetMask <= 0.0 && puddleMask <= 0.0) {
          return;
        }
        albedo *= 1.0 - darkenDropMinFlatten.x * saturate(porosity) * wetMask;
        float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
        roughness = lerp(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
        normal = normalize(lerp(normal, float3(0.0, 1.0, 0.0), ((float3)(saturate(darkenDropMinFlatten.w * puddleMask)))));
      }
      // @ashfox:generated-end wetness
      UNITY_INSTANCING_BUFFER_START(Props)
        UNITY_DEFINE_INSTANCED_PROP(float4, _AshfoxBatClip)
        UNITY_DEFINE_INSTANCED_PROP(float4, _AshfoxBatState)
      UNITY_INSTANCING_BUFFER_END(Props)
      struct appdata { float4 vertex : POSITION; float3 normal : NORMAL; float2 uv : TEXCOORD0; uint4 joints : BLENDINDICES; float4 weights : BLENDWEIGHT; UNITY_VERTEX_INPUT_INSTANCE_ID };
      struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float3 normal : TEXCOORD1; float3 worldPos : TEXCOORD2; float vSkyExposure : TEXCOORD3; };
      float4 SampleBat(int bone, int off, int row) { return tex2Dlod(_AshfoxBatTex, float4((bone * 3 + off + 0.5) * _AshfoxBatTex_TexelSize.x, (row + 0.5) * _AshfoxBatTex_TexelSize.y, 0, 0)); }
      // STEP visibility comes from r0. Only a visible-to-hidden edge needs
      // the incoming sibling's full parent transform from the same panel.
      int batNextBone(int bone, int r1, float4 fromRow, out float4 toRow) {
        toRow = fromRow;
        if (dot(fromRow.xyz, fromRow.xyz) == 0.0) return -1;
        toRow = SampleBat(bone, 0, r1);
        if (dot(toRow.xyz, toRow.xyz) > 0.0) return bone;
        int width = int(_AshfoxBatTex_TexelSize.z);
        int last = int(_AshfoxBatTex_TexelSize.w) - 1;
        float4 panel = SampleBat(bone, 0, last);
        if (panel.z != -2.0) return -1;
        int address = int(panel.x * 256.0 + panel.y * 65536.0 + panel.w * 16777216.0) + r1;
        if (address < 0 || address >= last * width) return -1;
        float4 link = SampleBat(0, address % width, address / width);
        int candidate = int(link.x * 256.0 + link.y * 65536.0);
        if (link.z != 1.0 || candidate < 0 || candidate >= width / 3) return -1;
        toRow = SampleBat(candidate, 0, r1);
        return candidate;
      }
      void AccumBone(int bone, float w, int r0, int r1, float f, float4 p4, float3 n3, inout float3 ap, inout float3 an) {
        if (w <= 0.0) return;
        float4 fromRow = SampleBat(bone, 0, r0);
        float4 toRow;
        int nextBone = batNextBone(bone, r1, fromRow, toRow);
        float blend = nextBone < 0 ? 0.0 : f;
        if (nextBone < 0) nextBone = bone;
        float4 c0 = lerp(fromRow, toRow, blend);
        float4 c1 = lerp(SampleBat(bone, 1, r0), SampleBat(nextBone, 1, r1), blend);
        float4 c2 = lerp(SampleBat(bone, 2, r0), SampleBat(nextBone, 2, r1), blend);
        ap += w * float3(dot(c0, p4), dot(c1, p4), dot(c2, p4));
        float3 r0n = c0.xyz * _AshfoxBatNormScale.xyz; float3 r1n = c1.xyz * _AshfoxBatNormScale.xyz; float3 r2n = c2.xyz * _AshfoxBatNormScale.xyz;
        float3 cf0 = cross(r1n, r2n); float3 cf1 = cross(r2n, r0n); float3 cf2 = cross(r0n, r1n);
        float sgn = dot(r0n, cf0) < 0.0 ? -1.0 : 1.0;
        an += w * sgn * float3(dot(cf0, n3), dot(cf1, n3), dot(cf2, n3));
      }
      v2f vert(appdata v) {
        UNITY_SETUP_INSTANCE_ID(v); v2f o;
        float4 clip = UNITY_ACCESS_INSTANCED_PROP(Props, _AshfoxBatClip); float4 st = UNITY_ACCESS_INSTANCED_PROP(Props, _AshfoxBatState);
        float3 lp = v.vertex.xyz; float3 ln = v.normal;
        float wsum = dot(v.weights, float4(1,1,1,1));
        if (wsum > 0.0 && clip.y > 0.0) {
          float dur = max(clip.z, 0.0001); float el = max(0.0, (_AshfoxBatTime - st.x) * st.y);
          float loc = clip.w > 0.5 ? fmod(el, dur) : min(el, dur); float fmax = max(0.0, clip.y - 1.0);
          float fr = clamp((loc / dur) * fmax, 0.0, fmax); int r0 = (int)clip.x + (int)floor(fr); int r1 = (int)clip.x + (int)min(floor(fr) + 1.0, fmax);
          float3 ap = 0; float3 an = 0; float4 p4 = float4(v.vertex.xyz, 1.0);
          AccumBone((int)v.joints.x, v.weights.x, r0, r1, frac(fr), p4, ln, ap, an);
          AccumBone((int)v.joints.y, v.weights.y, r0, r1, frac(fr), p4, ln, ap, an);
          AccumBone((int)v.joints.z, v.weights.z, r0, r1, frac(fr), p4, ln, ap, an);
          AccumBone((int)v.joints.w, v.weights.w, r0, r1, frac(fr), p4, ln, ap, an);
          lp = ap; float nl = length(an); if (nl > 0.00001) ln = an / nl;
        }
        o.pos = UnityObjectToClipPos(float4(lp, 1.0)); o.uv = v.uv; o.normal = UnityObjectToWorldNormal(ln); o.worldPos = mul(unity_ObjectToWorld, float4(lp, 1.0)).xyz; o.vSkyExposure = saturate(st.z); return o;
      }
      fixed4 frag(v2f i) : SV_Target {
        fixed4 col = tex2D(_MainTex, i.uv) * _Color;
        clip(col.a - _Cutoff);
        float3 wn = normalize(i.normal);
        float wetMask = ashfoxWetSkyMask(i.vSkyExposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
        float wetSheen = 0.0;
        if (wetMask > 0.0) {
          float rough = 0.78;
          ashfoxApplyWetnessPbr(col.rgb, rough, wn, wetMask, 0.0, 0.75, float4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN));
          float f1 = 1.0 - saturate(dot(wn, normalize(_WorldSpaceCameraPos - i.worldPos)));
          float f2 = f1 * f1;
          wetSheen = ashfoxWetVerticalSheen(wetMask, wn.y, f2 * f2, ASHFOX_WET_VERTICAL_SHEEN);
        }
        col.rgb *= (0.45 + 0.55 * saturate(wn.y * 0.5 + 0.5));
        col.rgb += wetSheen * 0.25;
        return col;
      }
      ENDCG
    }
  }
}
