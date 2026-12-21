Shader "Hidden/Ashfox/PostProcess"
{
    Properties
    {
        _MainTex ("Main", 2D) = "black" {}
    }

    SubShader
    {
        Cull Off ZWrite Off ZTest Always

        HLSLINCLUDE
        #include "UnityCG.cginc"

        // @ashfox:post-defines

        sampler2D _MainTex;
        sampler2D _AshfoxDepthNormalTex;
        sampler2D _AshfoxMaterialTex;
        sampler2D _AshfoxEmissiveTex;
        sampler2D _AshfoxGtaoTex;
        sampler2D _AshfoxSsrTex;
        sampler2D _AshfoxBloomTex;
        sampler2D _AshfoxHistoryTex;
        sampler2D _AshfoxVelocityTex;
        sampler2D _AshfoxTaaHistoryTex;
        sampler2D _AshfoxLumaTex;
        sampler2D _AshfoxExposureTex;
        sampler2D _AshfoxSourceTex;
        sampler2D _AshfoxBaseTex;

        float4x4 _AshfoxProj;
        float4x4 _AshfoxInvProj;
        float2 _AshfoxTexelSize;
        float2 _AshfoxJitterUv;
        float2 _AshfoxAxis;
        int _AshfoxDirections;
        int _AshfoxSteps;
        int _AshfoxSsrSteps;
        float _AshfoxRadiusM;
        float _AshfoxPower;
        float _AshfoxMaxDistM;
        float _AshfoxHistoryValid;
        float _AshfoxHistoryAlpha;
        float _AshfoxTaaAlpha;
        int _AshfoxUseHistory;
        int _AshfoxUseTaa;
        int _AshfoxUseAutoExposure;
        int _AshfoxResetExposure;
        float _AshfoxThreshold;
        float _AshfoxKnee;
        float _AshfoxExposureMul;
        float _AshfoxManualEv;
        float _AshfoxKeyValue;
        float _AshfoxCompEv;
        float _AshfoxMinEv;
        float _AshfoxMaxEv;
        float _AshfoxBrightSpeed;
        float _AshfoxDarkSpeed;
        float _AshfoxDtSeconds;
        float _AshfoxMinLum;
        float _AshfoxMaxLum;
        float _AshfoxVignetteWeight;
        float _AshfoxBloomIntensity;
        float _AshfoxIndirectShare;
        int _AshfoxUseGtao;
        int _AshfoxUseSsr;
        int _AshfoxUseBloom;
        int _AshfoxUseAgx;
        int _AshfoxDebugView;
        float3 _AshfoxEnvHorizon;
        float3 _AshfoxEnvZenith;

        // @ashfox:generated-start post
        // Generated from packages/library/sdk/shader-core/post.core.glsl (hlsl); do not edit.
        // Pure math post-processing kernels shared across Three, Godot, and Unity.
        // Frame contract v1: positive view-space depth (m; <=0 means sky/miss), normalized view normal.

        float ashfoxPostLuma(float3 c) {
          return dot(c, float3(0.2126, 0.7152, 0.0722));
        }

        float ashfoxPostLinearizeDepth(float ndcDepth, float nearM, float farM, int convention) {
          if (convention == 3) {
            return max(0.0, ndcDepth);
          }
          if (convention == 2) {
            float zr = clamp(ndcDepth, 1e-6, 1.0);
            return (nearM * farM) / (nearM + zr * (farM - nearM));
          }
          float z = (convention == 0) ? (ndcDepth * 2.0 - 1.0) : ndcDepth;
          float denom = (convention == 0)
            ? (farM + nearM - z * (farM - nearM))
            : (farM - z * (farM - nearM));
          if (abs(denom) < 1e-6) {
            return farM;
          }
          return (convention == 0) ? (2.0 * nearM * farM) / denom : (nearM * farM) / denom;
        }

        float3 ashfoxPostReconstructViewPos(float2 uv, float viewDepthM, float4x4 invProj) {
          float4 clip = float4(uv * 2.0 - 1.0, 1.0, 1.0);
          float4 view = mul(invProj, clip);
          float3 dir = view.xyz / max(abs(view.w), 1e-6);
          float scale = viewDepthM / max(abs(dir.z), 1e-6);
          return dir * scale;
        }

        float3 ashfoxPostSafeNormalize(float3 v) {
          float lenSq = dot(v, v);
          return lenSq > 1e-8 ? v * rsqrt(lenSq) : float3(0.0, 0.0, 1.0);
        }

        float ashfoxPostGtaoFalloff(float distM, float radiusM) {
          float start = radiusM * 0.6;
          return saturate((radiusM - distM) / max(radiusM - start, 1e-4));
        }

        float ashfoxPostGtaoSliceOccl(float3 viewDir, float3 delta, float radiusM, float bias) {
          float dist = length(delta);
          if (dist < 1e-4 || dist > radiusM) {
            return 0.0;
          }
          float3 dir = delta / dist;
          float cosAngle = dot(viewDir, dir);
          float falloff = ashfoxPostGtaoFalloff(dist, radiusM);
          return saturate((cosAngle - bias) * falloff);
        }

        float ashfoxPostBilateralWeight(
          float depthCenter,
          float depthTap,
          float3 normCenter,
          float3 normTap,
          float depthSigmaM,
          float normPower
        ) {
          float dz = abs(depthCenter - depthTap);
          float wd = exp(-dz / max(depthSigmaM, 1e-4));
          float nd = saturate(dot(ashfoxPostSafeNormalize(normCenter), ashfoxPostSafeNormalize(normTap)));
          float wn = pow(nd, normPower);
          return wd * wn;
        }

        float ashfoxPostSsrEdgeFade(float2 uv, float margin) {
          float2 lo = smoothstep(float2(0.0, 0.0), float2(margin, margin), uv);
          float2 hi = smoothstep(float2(0.0, 0.0), float2(margin, margin), float2(1.0, 1.0) - uv);
          return lo.x * lo.y * hi.x * hi.y;
        }

        // Dielectric water Schlick Fresnel for IOR 1.333: F0 = ((1.333 - 1) / (1.333 + 1))^2 ≈ 0.0203732.
        float ashfoxPostWaterFresnel(float cosTheta) {
          float f0 = 0.0203732;
          float m = 1.0 - saturate(cosTheta);
          float m2 = m * m;
          return f0 + (1.0 - f0) * m2 * m2 * m;
        }

        float ashfoxPostSsrWeight(
          float roughness,
          float puddleCoverage,
          float reflectMask,
          float cosTheta
        ) {
          float r = clamp(roughness, 0.0, 1.0);
          float p = clamp(puddleCoverage, 0.0, 1.0);
          float m = clamp(reflectMask, 0.0, 1.0);
          float gloss = smoothstep(0.58, 0.08, r);
          gloss *= gloss;
          float nfF0 = lerp(0.04, 0.0203732, m);
          float nfOneMinus = saturate(1.0 - cosTheta);
          float nfF = nfF0 + (1.0 - nfF0) * pow(nfOneMinus, 5.0);
          float nfBase = max(gloss * 0.55 * (1.0 - step(0.58, r)), m * 0.9);
          float nonFilmW = saturate(nfBase * (0.22 + 0.78 * saturate(nfF * 3.5)));
          if (p <= 0.0) {
            return nonFilmW;
          }
          return saturate(lerp(nonFilmW, ashfoxPostWaterFresnel(cosTheta), p));
        }

        float ashfoxPostSsrHitValid(
          float sceneDepthM,
          float rayDepthM,
          float thicknessM,
          float normalDotRay
        ) {
          if (sceneDepthM <= 0.0 || rayDepthM <= 0.0) {
            return 0.0;
          }
          float diff = rayDepthM - sceneDepthM;
          if (diff < 0.0 || diff > thicknessM) {
            return 0.0;
          }
          return normalDotRay < 0.1 ? 1.0 : 0.0;
        }

        float3 ashfoxPostEnvMissRadiance(
          float3 reflDir,
          float3 horizonRgb,
          float3 zenithRgb,
          float roughness
        ) {
          float up = saturate(reflDir.y * 0.5 + 0.5);
          float blur = lerp(1.0, 0.5, saturate(roughness));
          float3 sky = lerp(horizonRgb, zenithRgb, pow(up, 0.85 * blur));
          float groundDim = lerp(0.28, 1.0, smoothstep(-0.15, 0.15, reflDir.y));
          return sky * groundDim;
        }

        // Live world-space sky and storm-deck environment radiance matching worldSky.frag.glsl.
        float3 ashfoxPostStormEnvRadiance(
          float3 worldReflDir,
          float3 horizonRgb,
          float3 zenithRgb,
          float storm,
          float cloudCover,
          float daylight,
          float roughness
        ) {
          float s = clamp(storm, 0.0, 1.0);
          float cov = clamp(cloudCover, 0.0, 1.0);
          float day = clamp(daylight, 0.0, 1.0);
          float h = clamp(worldReflDir.y, 0.0, 1.0);
          float blur = lerp(1.0, 0.5, saturate(roughness));
          float3 baseSky = lerp(horizonRgb, zenithRgb, pow(max(h, 0.0), 0.75 * blur));
          float skyLum = ashfoxPostLuma(baseSky);
          float3 desat = lerp(baseSky, ((float3)(skyLum)), s * 0.85);
          float3 dayOvercast = lerp(desat, ((float3)(skyLum * lerp(0.88, 0.62, cov))), s * 0.45);
          float nightStorm = s * (1.0 - day);
          float3 stormGlow = lerp(
            float3(0.085, 0.088, 0.095),
            float3(0.16, 0.165, 0.178),
            smoothstep(0.0, 0.45, h)
          );
          float3 liveSky = lerp(dayOvercast, max(dayOvercast, stormGlow), nightStorm * 0.9);
          float groundDim = lerp(0.28, 1.0, smoothstep(-0.15, 0.15, worldReflDir.y));
          return max(liveSky, ((float3)(0.0))) * groundDim;
        }

        float3 ashfoxPostBloomThreshold(float3 emissiveLinear, float threshold, float knee) {
          float3 c = max(emissiveLinear, ((float3)(0.0)));
          float br = max(c.r, max(c.g, c.b));
          float k = max(knee, 1e-4);
          float soft = clamp(br - threshold + k, 0.0, 2.0 * k);
          soft = (soft * soft) / (4.0 * k);
          float contrib = max(soft, br - threshold) / max(br, 1e-4);
          return c * max(contrib, 0.0);
        }

        float ashfoxPostKarisWeight(float3 colorLinear) {
          return 1.0 / (1.0 + max(ashfoxPostLuma(max(colorLinear, ((float3)(0.0)))), 0.0));
        }

        float3 ashfoxPostClipAabb(float3 minC, float3 maxC, float3 history) {
          float3 center = 0.5 * (maxC + minC);
          float3 extent = 0.5 * (maxC - minC) + ((float3)(1e-4));
          float3 offset = history - center;
          float3 unit = abs(offset / extent);
          float maxUnit = max(unit.x, max(unit.y, unit.z));
          return maxUnit > 1.0 ? center + offset / maxUnit : history;
        }

        float ashfoxPostHistoryWeight(
          float prevDepthM,
          float currDepthM,
          float baseAlpha,
          float historyValid
        ) {
          if (historyValid < 0.5 || prevDepthM <= 0.0 || currDepthM <= 0.0) {
            return 1.0;
          }
          float rel = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
          return rel > 0.12 ? 1.0 : clamp(baseAlpha, 0.0, 1.0);
        }

        float3 ashfoxPostAgxInset(float3 c) {
          return float3(
            dot(float3(0.842479062253094, 0.0784335999999992, 0.0792237451477643), c),
            dot(float3(0.0423282422610123, 0.878468636469772, 0.0791661274605434), c),
            dot(float3(0.0423756549057051, 0.0784336, 0.879142973793104), c)
          );
        }

        float3 ashfoxPostAgxOutset(float3 c) {
          return float3(
            dot(float3(1.19687900512017, -0.0980208811401368, -0.0990297440797205), c),
            dot(float3(-0.0528968517574562, 1.15190312990417, -0.0989611768448433), c),
            dot(float3(-0.0529716355144438, -0.0980434501171241, 1.15107367264116), c)
          );
        }

        float3 ashfoxPostAgxContrast(float3 x) {
          float3 x2 = x * x;
          float3 x4 = x2 * x2;
          return 15.5 * x4 * x2
            - 40.14 * x4 * x
            + 31.96 * x4
            - 6.868 * x2 * x
            + 0.4298 * x2
            + 0.1191 * x
            - 0.00232;
        }

        float3 ashfoxPostAgxLinear(float3 colorLinear, float exposureMul) {
          float3 c = max(colorLinear * exposureMul, ((float3)(0.0)));
          c = ashfoxPostAgxInset(c);
          c = max(c, ((float3)(1e-10)));
          c = log2(c);
          c = (c - ((float3)(-12.47393))) / (4.026069 - (-12.47393));
          c = clamp(c, ((float3)(0.0)), ((float3)(1.0)));
          c = ashfoxPostAgxContrast(c);
          c = ashfoxPostAgxOutset(c);
          c = max(c, ((float3)(0.0)));
          // Filmic AgX Punchy display look: anchored deep blacks, crisp midtones, smooth highlight roll-off.
          float3 lin = clamp(pow(c, ((float3)(2.2))), ((float3)(0.0)), ((float3)(1.0)));
          lin = max(lin - ((float3)(0.002)), ((float3)(0.0))) * 1.06;
          lin = pow(clamp(lin, ((float3)(0.0)), ((float3)(1.0))), ((float3)(1.26)));
          float luma = ashfoxPostLuma(lin);
          lin = max(lerp(((float3)(luma)), lin, 1.18), ((float3)(0.0)));
          return clamp(lin, ((float3)(0.0)), ((float3)(1.0)));
        }

        float3 ashfoxPostLinearToSrgb(float3 c) {
          float3 lin = clamp(c, ((float3)(0.0)), ((float3)(1.0)));
          float3 lo = lin * 12.92;
          float3 hi = 1.055 * pow(max(lin, ((float3)(1e-8))), ((float3)(1.0 / 2.4))) - 0.055;
          return float3(
            lin.r <= 0.0031308 ? lo.r : hi.r,
            lin.g <= 0.0031308 ? lo.g : hi.g,
            lin.b <= 0.0031308 ? lo.b : hi.b
          );
        }

        float3 ashfoxPostApplyGtao(float3 sceneLinear, float3 emissiveLinear, float ao, float indirectShare) {
          float clampedAo = clamp(ao, 0.0, 1.0);
          float3 base = max(sceneLinear - max(emissiveLinear, ((float3)(0.0))), ((float3)(0.0)));
          float factor = lerp(1.0, clampedAo, clamp(indirectShare, 0.0, 1.0));
          return base * factor + max(emissiveLinear, ((float3)(0.0)));
        }

        float3 ashfoxPostComposite(
          float3 sceneLinear,
          float3 emissiveLinear,
          float ao,
          float3 ssrLinear,
          float ssrWeight,
          float3 bloomLinear,
          float exposureMul,
          float bloomIntensity,
          float indirectShare,
          int applyAgx
        ) {
          float3 lit = ashfoxPostApplyGtao(sceneLinear, emissiveLinear, ao, indirectShare);
          lit = lerp(lit, max(ssrLinear, ((float3)(0.0))), clamp(ssrWeight, 0.0, 1.0));
          lit += max(bloomLinear, ((float3)(0.0))) * max(bloomIntensity, 0.0);
          if (applyAgx != 0) {
            return ashfoxPostAgxLinear(lit, exposureMul);
          }
          return clamp(lit * exposureMul, ((float3)(0.0)), ((float3)(1.0)));
        }

        // Phase 2 camera optics: auto-exposure metering, asymmetric adaptation, and TAA resolve.

        float ashfoxPostLogLum(float3 colorLinear, float minLum, float maxLum) {
          float luma = clamp(ashfoxPostLuma(max(colorLinear, ((float3)(0.0)))), max(minLum, 1e-6), max(maxLum, 1e-5));
          return log(luma);
        }

        float ashfoxPostLuminanceWeight(float2 uv, float sceneAlpha, float vignetteWeight) {
          if (sceneAlpha <= 0.01) {
            return 0.0;
          }
          float2 centered = uv * 2.0 - 1.0;
          float r2 = dot(centered, centered);
          float center = exp(-r2 * 0.85);
          return lerp(1.0, center, saturate(vignetteWeight));
        }

        float ashfoxPostTargetEv(
          float avgLogLum,
          float keyValue,
          float compEv,
          float minEv,
          float maxEv
        ) {
          float lum = max(exp(clamp(avgLogLum, -16.0, 16.0)), 1e-6);
          float rawEv = log2(max(keyValue, 1e-6) / lum) + compEv;
          return clamp(rawEv, minEv, maxEv);
        }

        float ashfoxPostAdaptEv(
          float currentEv,
          float targetEv,
          float dtSeconds,
          float brightSpeed,
          float darkSpeed,
          float minEv,
          float maxEv
        ) {
          float dt = max(dtSeconds, 0.0);
          float cur = clamp(currentEv, minEv, maxEv);
          float tgt = clamp(targetEv, minEv, maxEv);
          float speed = tgt < cur ? max(brightSpeed, 0.0) : max(darkSpeed, 0.0);
          float alpha = 1.0 - exp(-speed * dt);
          return clamp(cur + (tgt - cur) * alpha, minEv, maxEv);
        }

        float2 ashfoxPostMotionUv(float4 currClip, float4 prevClip) {
          float cw = abs(currClip.w) > 1e-6 ? currClip.w : 1.0;
          float pw = abs(prevClip.w) > 1e-6 ? prevClip.w : 1.0;
          float2 currNdc = currClip.xy / cw;
          float2 prevNdc = prevClip.xy / pw;
          return (prevNdc - currNdc) * 0.5;
        }

        float2 ashfoxPostReliefMotionUv(
          float2 currViewDirXy,
          float2 prevViewDirXy,
          float pomDepthM,
          float viewDirZ
        ) {
          float denom = max(abs(viewDirZ), 0.25);
          return (currViewDirXy - prevViewDirXy) * (pomDepthM / denom);
        }

        float3 ashfoxPostRgbToYCoCg(float3 c) {
          float y = dot(c, float3(0.25, 0.5, 0.25));
          float co = dot(c, float3(0.5, 0.0, -0.5));
          float cg = dot(c, float3(-0.25, 0.5, -0.25));
          return float3(y, co, cg);
        }

        float3 ashfoxPostYCoCgToRgb(float3 ycocg) {
          float y = ycocg.x;
          float co = ycocg.y;
          float cg = ycocg.z;
          return max(float3(y + co - cg, y + cg, y - co - cg), ((float3)(0.0)));
        }

        float ashfoxPostTaaExposureWeight(float prevExpMul, float currExpMul, float baseAlpha) {
          float p = max(prevExpMul, 1e-6);
          float c = max(currExpMul, 1e-6);
          float jump = abs(log2(c / p));
          float relax = saturate(jump * 0.5);
          return clamp(lerp(baseAlpha, 1.0, relax), 0.0, 1.0);
        }

        float3 ashfoxPostCompensateExposure(float3 colorLinear, float prevExpMul, float currExpMul) {
          float ratio = clamp(max(currExpMul, 1e-6) / max(prevExpMul, 1e-6), 0.25, 4.0);
          return max(colorLinear * ratio, ((float3)(0.0)));
        }

        float ashfoxPostTaaAlpha(
          float baseAlpha,
          float reactiveWeight,
          float reliefWeight,
          float prevDepthM,
          float currDepthM,
          float prevExpMul,
          float currExpMul,
          float historyValid,
          int outOfBounds
        ) {
          if (historyValid < 0.5 || outOfBounds != 0) {
            return 1.0;
          }
          if ((prevDepthM <= 0.0) != (currDepthM <= 0.0)) {
            return 1.0;
          }
          if (currDepthM > 0.0 && prevDepthM > 0.0) {
            float relDepth = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
            if (relDepth > 0.1) {
              return 1.0;
            }
          }
          float expAlpha = ashfoxPostTaaExposureWeight(prevExpMul, currExpMul, baseAlpha);
          float reactive = saturate(reactiveWeight);
          float relief = saturate(reliefWeight) * 0.45;
          return clamp(max(expAlpha, max(reactive, relief)), 0.03, 1.0);
        }

        float3 ashfoxPostTaaResolve(
          float3 currLinear,
          float3 prevLinear,
          float3 minYCoCg,
          float3 maxYCoCg,
          float alpha
        ) {
          float3 prevY = ashfoxPostRgbToYCoCg(max(prevLinear, ((float3)(0.0))));
          float3 clampedY = ashfoxPostClipAabb(minYCoCg, maxYCoCg, prevY);
          float3 clampedRgb = ashfoxPostYCoCgToRgb(clampedY);
          return max(lerp(clampedRgb, max(currLinear, ((float3)(0.0))), clamp(alpha, 0.0, 1.0)), ((float3)(0.0)));
        }
        // @ashfox:generated-end post

        struct Varyings
        {
            float4 pos : SV_POSITION;
            float2 uv : TEXCOORD0;
        };

        Varyings AshfoxPostVert(appdata_img v)
        {
            Varyings o;
            o.pos = UnityObjectToClipPos(v.vertex);
            o.uv = v.texcoord;
            return o;
        }

        float AshfoxPostHash12(float2 p)
        {
            float3 p3 = frac(float3(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return frac((p3.x + p3.y) * p3.z);
        }

        float2 AshfoxPostProjectUv(float3 viewPos)
        {
            float4 clip = mul(_AshfoxProj, float4(viewPos, 1.0));
            if (abs(clip.w) < 1e-5) return float2(-1.0, -1.0);
            return (clip.xy / clip.w) * 0.5 + 0.5;
        }
        ENDHLSL

        Pass
        {
            Name "Gtao"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragGtao

            float4 FragGtao(Varyings i) : SV_Target
            {
                float4 dn = tex2D(_AshfoxDepthNormalTex, i.uv);
                float depthM = dn.a;
                if (depthM <= 0.0) return float4(1.0, 0.0, 0.0, 1.0);
                float4 mat = tex2D(_AshfoxMaterialTex, i.uv);
                float4 em = tex2D(_AshfoxEmissiveTex, i.uv);
                if (mat.b > 0.5 || em.a > 0.5) return float4(1.0, depthM, 0.0, 1.0);
                float3 viewPos = ashfoxPostReconstructViewPos(i.uv, depthM, _AshfoxInvProj);
                float3 viewNormal = ashfoxPostSafeNormalize(dn.rgb);
                float noise = AshfoxPostHash12(i.pos.xy);
                float radiusPx = clamp((_AshfoxRadiusM / max(depthM, 0.5)) * (0.5 / max(_AshfoxTexelSize.y, 1e-4)), 2.0, 40.0);
                float occSum = 0.0;
                float weightSum = 0.0;
                float dirs = (float)max(_AshfoxDirections, 1);
                float steps = (float)max(_AshfoxSteps, 1);
                for (int d = 0; d < 8; d++)
                {
                    if (d >= _AshfoxDirections) break;
                    float angle = ((float)d + noise) * (3.14159265 / dirs);
                    float2 dir2 = float2(cos(angle), sin(angle));
                    for (int s = 1; s <= 4; s++)
                    {
                        if (s > _AshfoxSteps) break;
                        float fracS = ((float)s - 0.35 + noise * 0.25) / steps;
                        float2 offsetUv = dir2 * (radiusPx * fracS) * _AshfoxTexelSize;
                        float2 uvPos = saturate(i.uv + offsetUv);
                        float2 uvNeg = saturate(i.uv - offsetUv);
                        float4 dnPos = tex2D(_AshfoxDepthNormalTex, uvPos);
                        float4 dnNeg = tex2D(_AshfoxDepthNormalTex, uvNeg);
                        if (dnPos.a > 0.0)
                        {
                            float3 delta = ashfoxPostReconstructViewPos(uvPos, dnPos.a, _AshfoxInvProj) - viewPos;
                            float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
                            occSum += ashfoxPostGtaoSliceOccl(viewNormal, delta, _AshfoxRadiusM, 0.08) * (0.5 + 0.5 * nd);
                            weightSum += 1.0;
                        }
                        if (dnNeg.a > 0.0)
                        {
                            float3 delta = ashfoxPostReconstructViewPos(uvNeg, dnNeg.a, _AshfoxInvProj) - viewPos;
                            float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
                            occSum += ashfoxPostGtaoSliceOccl(viewNormal, delta, _AshfoxRadiusM, 0.08) * (0.5 + 0.5 * nd);
                            weightSum += 1.0;
                        }
                    }
                }
                float ao = weightSum > 0.0 ? 1.0 - clamp(occSum / weightSum * 1.45, 0.0, 0.92) : 1.0;
                ao = pow(saturate(ao * mat.a), _AshfoxPower);
                return float4(ao, depthM, 0.0, 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "GtaoBlur"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragGtaoBlur

            float4 FragGtaoBlur(Varyings i) : SV_Target
            {
                float4 centerGtao = tex2D(_AshfoxGtaoTex, i.uv);
                float4 centerDn = tex2D(_AshfoxDepthNormalTex, i.uv);
                if (centerDn.a <= 0.0) return float4(1.0, 0.0, 0.0, 1.0);
                float sum = centerGtao.r;
                float total = 1.0;
                float sigmaM = max(0.35, centerDn.a * 0.06);
                for (int k = -2; k <= 2; k++)
                {
                    if (k == 0) continue;
                    float2 tapUv = saturate(i.uv + _AshfoxAxis * _AshfoxTexelSize * (float)k);
                    float4 tapDn = tex2D(_AshfoxDepthNormalTex, tapUv);
                    if (tapDn.a <= 0.0) continue;
                    float w = ashfoxPostBilateralWeight(centerDn.a, tapDn.a, centerDn.rgb, tapDn.rgb, sigmaM, 8.0);
                    w *= (abs(k) == 1) ? 0.72 : 0.35;
                    sum += tex2D(_AshfoxGtaoTex, tapUv).r * w;
                    total += w;
                }
                return float4(sum / max(total, 1e-4), centerDn.a, 0.0, 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "Ssr"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragSsr

            float4 FragSsr(Varyings i) : SV_Target
            {
                float4 dn = tex2D(_AshfoxDepthNormalTex, i.uv);
                if (dn.a <= 0.0) return float4(0.0, 0.0, 0.0, 0.0);
                float4 mat = tex2D(_AshfoxMaterialTex, i.uv);
                float3 viewPos = ashfoxPostReconstructViewPos(i.uv, dn.a, _AshfoxInvProj);
                float3 viewNorm = ashfoxPostSafeNormalize(dn.rgb);
                float3 viewDir = ashfoxPostSafeNormalize(viewPos);
                float cosTheta = max(dot(-viewDir, viewNorm), 0.0);
                float reflW = ashfoxPostSsrWeight(mat.r, mat.g, mat.b, cosTheta);
                if (reflW < 0.015) return float4(0.0, 0.0, 0.0, 0.0);
                float3 reflDir = reflect(viewDir, viewNorm);
                float3 envMiss = ashfoxPostEnvMissRadiance(reflDir, _AshfoxEnvHorizon, _AshfoxEnvZenith, mat.r) * 0.45;
                float3 curr = envMiss;
                float hitConf = 0.0;
                if (reflDir.z < 0.95)
                {
                    float stepLen = _AshfoxMaxDistM / (float)max(_AshfoxSsrSteps, 1);
                    float thicknessM = max(0.35, stepLen * 1.45);
                    float3 rayPos = viewPos + viewNorm * max(0.04, dn.a * 0.004);
                    for (int s = 1; s <= 40; s++)
                    {
                        if (s > _AshfoxSsrSteps) break;
                        float t = ((float)s - 0.5) * stepLen * (0.65 + 0.7 * (float)s / (float)max(_AshfoxSsrSteps, 1));
                        float3 samplePos = rayPos + reflDir * t;
                        float rayDepthM = -samplePos.z;
                        if (rayDepthM <= 0.05) break;
                        float2 hitUv = AshfoxPostProjectUv(samplePos);
                        if (hitUv.x < 0.0 || hitUv.x > 1.0 || hitUv.y < 0.0 || hitUv.y > 1.0) break;
                        float4 hitDn = tex2D(_AshfoxDepthNormalTex, hitUv);
                        float valid = ashfoxPostSsrHitValid(hitDn.a, rayDepthM, thicknessM, dot(ashfoxPostSafeNormalize(hitDn.rgb), reflDir));
                        if (valid > 0.5)
                        {
                            float fade = ashfoxPostSsrEdgeFade(hitUv, 0.08);
                            curr = lerp(envMiss, tex2D(_MainTex, hitUv).rgb, fade);
                            hitConf = fade;
                            break;
                        }
                    }
                }
                float3 resolved = curr;
                if (_AshfoxUseHistory != 0 && _AshfoxHistoryValid > 0.5)
                {
                    float4 prev = tex2D(_AshfoxHistoryTex, i.uv);
                    float3 n0 = tex2D(_MainTex, saturate(i.uv + float2(_AshfoxTexelSize.x, 0.0))).rgb;
                    float3 n1 = tex2D(_MainTex, saturate(i.uv - float2(_AshfoxTexelSize.x, 0.0))).rgb;
                    float3 n2 = tex2D(_MainTex, saturate(i.uv + float2(0.0, _AshfoxTexelSize.y))).rgb;
                    float3 n3 = tex2D(_MainTex, saturate(i.uv - float2(0.0, _AshfoxTexelSize.y))).rgb;
                    float3 minC = min(curr, min(min(n0, n1), min(n2, n3)));
                    float3 maxC = max(curr, max(max(n0, n1), max(n2, n3)));
                    float3 clampedPrev = ashfoxPostClipAabb(minC, maxC, prev.rgb);
                    float alpha = ashfoxPostHistoryWeight(prev.a > 0.0 ? dn.a : 0.0, dn.a, _AshfoxHistoryAlpha, _AshfoxHistoryValid);
                    resolved = lerp(clampedPrev, curr, alpha);
                }
                return float4(resolved, reflW * (0.18 + 0.82 * hitConf));
            }
            ENDHLSL
        }

        Pass
        {
            Name "BloomExtract"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragBloomExtract

            float4 FragBloomExtract(Varyings i) : SV_Target
            {
                float4 em = tex2D(_AshfoxEmissiveTex, i.uv);
                return float4(ashfoxPostBloomThreshold(em.rgb * em.a, _AshfoxThreshold, _AshfoxKnee), 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "BloomDown"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragBloomDown

            float4 FragBloomDown(Varyings i) : SV_Target
            {
                float2 o = _AshfoxTexelSize;
                float3 c0 = tex2D(_AshfoxSourceTex, i.uv).rgb;
                float3 c1 = tex2D(_AshfoxSourceTex, saturate(i.uv + float2(-o.x, -o.y))).rgb;
                float3 c2 = tex2D(_AshfoxSourceTex, saturate(i.uv + float2(o.x, -o.y))).rgb;
                float3 c3 = tex2D(_AshfoxSourceTex, saturate(i.uv + float2(-o.x, o.y))).rgb;
                float3 c4 = tex2D(_AshfoxSourceTex, saturate(i.uv + float2(o.x, o.y))).rgb;
                float w0 = ashfoxPostKarisWeight(c0) * 0.4;
                float w1 = ashfoxPostKarisWeight(c1) * 0.15;
                float w2 = ashfoxPostKarisWeight(c2) * 0.15;
                float w3 = ashfoxPostKarisWeight(c3) * 0.15;
                float w4 = ashfoxPostKarisWeight(c4) * 0.15;
                float sumW = max(w0 + w1 + w2 + w3 + w4, 1e-4);
                return float4((c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4) / sumW, 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "BloomUp"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragBloomUp

            float4 FragBloomUp(Varyings i) : SV_Target
            {
                float2 o = _AshfoxTexelSize * 1.25;
                float3 s = tex2D(_AshfoxSourceTex, i.uv).rgb * 4.0;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(-o.x, 0.0))).rgb * 2.0;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(o.x, 0.0))).rgb * 2.0;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(0.0, -o.y))).rgb * 2.0;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(0.0, o.y))).rgb * 2.0;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(-o.x, -o.y))).rgb;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(o.x, -o.y))).rgb;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(-o.x, o.y))).rgb;
                s += tex2D(_AshfoxSourceTex, saturate(i.uv + float2(o.x, o.y))).rgb;
                return float4(tex2D(_AshfoxBaseTex, i.uv).rgb + s * (1.0 / 16.0), 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "Composite"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragComposite

            float4 FragComposite(Varyings i) : SV_Target
            {
                float4 scene = tex2D(_MainTex, i.uv);
                float4 dn = tex2D(_AshfoxDepthNormalTex, i.uv);
                float4 mat = tex2D(_AshfoxMaterialTex, i.uv);
                float4 em = tex2D(_AshfoxEmissiveTex, i.uv);
                float ao = _AshfoxUseGtao != 0 ? tex2D(_AshfoxGtaoTex, i.uv).r : 1.0;
                float4 ssr = _AshfoxUseSsr != 0 ? tex2D(_AshfoxSsrTex, i.uv) : float4(0.0, 0.0, 0.0, 0.0);
                float3 bloom = _AshfoxUseBloom != 0 ? tex2D(_AshfoxBloomTex, i.uv).rgb : float3(0.0, 0.0, 0.0);
                if (_AshfoxDebugView == 1) return float4(ashfoxPostLinearToSrgb(((float3)(dn.a > 0.0 ? saturate(dn.a / 80.0) : 0.0))), 1.0);
                if (_AshfoxDebugView == 2) return float4(ashfoxPostLinearToSrgb(saturate(dn.rgb * 0.5 + 0.5)), 1.0);
                if (_AshfoxDebugView == 3) return float4(ashfoxPostLinearToSrgb(((float3)(mat.r))), 1.0);
                if (_AshfoxDebugView == 4) return float4(ashfoxPostLinearToSrgb(((float3)(mat.g))), 1.0);
                if (_AshfoxDebugView == 5) return float4(ashfoxPostLinearToSrgb(saturate(em.rgb * em.a)), 1.0);
                if (_AshfoxDebugView == 6) return float4(ashfoxPostLinearToSrgb(((float3)(ao))), 1.0);
                if (_AshfoxDebugView == 7) return float4(ashfoxPostLinearToSrgb(saturate(ssr.rgb * ssr.a)), 1.0);
                if (_AshfoxDebugView == 8) return float4(ashfoxPostLinearToSrgb(saturate(bloom)), 1.0);
                if (_AshfoxDebugView == 9) return float4(ashfoxPostLinearToSrgb(saturate(tex2D(_AshfoxHistoryTex, i.uv).rgb)), 1.0);
                if (_AshfoxDebugView == 10) return float4(ashfoxPostLinearToSrgb(saturate(float3(abs(tex2D(_AshfoxVelocityTex, i.uv).xy) * 20.0, 0.0))), 1.0);
                if (_AshfoxDebugView == 11) return float4(ashfoxPostLinearToSrgb(saturate(tex2D(_AshfoxTaaHistoryTex, i.uv).rgb)), 1.0);
                if (_AshfoxDebugView == 12) return float4(ashfoxPostLinearToSrgb(saturate(float3(tex2D(_AshfoxVelocityTex, i.uv).ba, 0.0))), 1.0);
                float3 baseLin = _AshfoxUseTaa != 0 ? tex2D(_AshfoxTaaHistoryTex, i.uv).rgb : scene.rgb;
                float expMul = _AshfoxUseAutoExposure != 0 ? tex2D(_AshfoxExposureTex, float2(0.5, 0.5)).b : _AshfoxExposureMul;
                float3 lin = ashfoxPostComposite(
                    baseLin,
                    em.rgb * em.a,
                    ao,
                    ssr.rgb,
                    ssr.a,
                    bloom,
                    expMul,
                    _AshfoxBloomIntensity,
                    _AshfoxIndirectShare,
                    _AshfoxUseAgx
                );
                return float4(ashfoxPostLinearToSrgb(lin), scene.a);
            }
            ENDHLSL
        }

        Pass
        {
            Name "LumaInit"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragLumaInit

            float4 FragLumaInit(Varyings i) : SV_Target
            {
                float sumLog = 0.0;
                float sumW = 0.0;
                for (int y = 0; y < 2; y++)
                {
                    for (int x = 0; x < 2; x++)
                    {
                        float2 suv = saturate(i.uv + float2((float)x - 0.5, (float)y - 0.5) * _AshfoxTexelSize);
                        float4 s = tex2D(_MainTex, suv);
                        float w = ashfoxPostLuminanceWeight(suv, s.a, _AshfoxVignetteWeight);
                        if (w > 0.0)
                        {
                            sumLog += ashfoxPostLogLum(s.rgb, _AshfoxMinLum, _AshfoxMaxLum) * w;
                            sumW += w;
                        }
                    }
                }
                return float4(sumLog, sumW, 0.0, 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "LumaDown"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragLumaDown

            float4 FragLumaDown(Varyings i) : SV_Target
            {
                float2 sum = float2(0.0, 0.0);
                for (int y = -2; y < 2; y++)
                {
                    for (int x = -2; x < 2; x++)
                    {
                        float2 suv = saturate(i.uv + (float2((float)x, (float)y) + 0.5) * _AshfoxTexelSize);
                        sum += tex2D(_AshfoxLumaTex, suv).rg;
                    }
                }
                return float4(sum, 0.0, 1.0);
            }
            ENDHLSL
        }

        Pass
        {
            Name "LumaAdapt"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragLumaAdapt

            float4 FragLumaAdapt(Varyings i) : SV_Target
            {
                if (_AshfoxUseAutoExposure == 0)
                {
                    float mul = exp2(_AshfoxManualEv);
                    return float4(_AshfoxManualEv, _AshfoxManualEv, mul, mul);
                }
                float2 luma = tex2D(_AshfoxLumaTex, float2(0.5, 0.5)).rg;
                float avgLog = luma.g > 1e-4 ? (luma.r / luma.g) : log(max(_AshfoxKeyValue, 1e-4));
                float targetEv = ashfoxPostTargetEv(avgLog, _AshfoxKeyValue, _AshfoxCompEv, _AshfoxMinEv, _AshfoxMaxEv);
                float4 prev = tex2D(_AshfoxExposureTex, float2(0.5, 0.5));
                float adaptedEv = _AshfoxResetExposure != 0
                    ? targetEv
                    : ashfoxPostAdaptEv(prev.r, targetEv, _AshfoxDtSeconds, _AshfoxBrightSpeed, _AshfoxDarkSpeed, _AshfoxMinEv, _AshfoxMaxEv);
                float prevMul = _AshfoxResetExposure != 0 ? exp2(targetEv) : max(prev.b, 1e-6);
                return float4(adaptedEv, targetEv, exp2(adaptedEv), prevMul);
            }
            ENDHLSL
        }

        Pass
        {
            Name "Taa"
            HLSLPROGRAM
            #pragma vertex AshfoxPostVert
            #pragma fragment FragTaa

            float4 FragTaa(Varyings i) : SV_Target
            {
                float2 currUv = saturate(i.uv + _AshfoxJitterUv);
                float3 curr = max(tex2D(_MainTex, currUv).rgb, float3(0.0, 0.0, 0.0));
                float currDepth = tex2D(_AshfoxDepthNormalTex, i.uv).a;
                if (_AshfoxUseTaa == 0 || _AshfoxHistoryValid < 0.5) return float4(curr, currDepth);

                float2 bestUv = i.uv;
                float bestDepth = currDepth > 0.0 ? currDepth : 1e6;
                float3 cy0 = ashfoxPostRgbToYCoCg(curr);
                float kw0 = ashfoxPostKarisWeight(curr);
                float3 m1 = cy0 * kw0;
                float3 m2 = cy0 * cy0 * kw0;
                float wSum = kw0;
                float3 minY = cy0;
                float3 maxY = cy0;
                float2 ofsX = float2(_AshfoxTexelSize.x, 0.0);
                float2 ofsY = float2(0.0, _AshfoxTexelSize.y);
                float2 uv0 = saturate(i.uv - ofsX);
                float2 uv1 = saturate(i.uv + ofsX);
                float2 uv2 = saturate(i.uv - ofsY);
                float2 uv3 = saturate(i.uv + ofsY);
                float d0 = tex2D(_AshfoxDepthNormalTex, uv0).a;
                if (d0 > 0.0 && d0 < bestDepth) { bestDepth = d0; bestUv = uv0; }
                float d1 = tex2D(_AshfoxDepthNormalTex, uv1).a;
                if (d1 > 0.0 && d1 < bestDepth) { bestDepth = d1; bestUv = uv1; }
                float d2 = tex2D(_AshfoxDepthNormalTex, uv2).a;
                if (d2 > 0.0 && d2 < bestDepth) { bestDepth = d2; bestUv = uv2; }
                float d3 = tex2D(_AshfoxDepthNormalTex, uv3).a;
                if (d3 > 0.0 && d3 < bestDepth) { bestDepth = d3; bestUv = uv3; }
                float3 c0 = max(tex2D(_MainTex, saturate(currUv - ofsX)).rgb, float3(0.0, 0.0, 0.0));
                float3 c1 = max(tex2D(_MainTex, saturate(currUv + ofsX)).rgb, float3(0.0, 0.0, 0.0));
                float3 c2 = max(tex2D(_MainTex, saturate(currUv - ofsY)).rgb, float3(0.0, 0.0, 0.0));
                float3 c3 = max(tex2D(_MainTex, saturate(currUv + ofsY)).rgb, float3(0.0, 0.0, 0.0));
                float3 y0 = ashfoxPostRgbToYCoCg(c0); float k0 = ashfoxPostKarisWeight(c0);
                float3 y1 = ashfoxPostRgbToYCoCg(c1); float k1 = ashfoxPostKarisWeight(c1);
                float3 y2 = ashfoxPostRgbToYCoCg(c2); float k2 = ashfoxPostKarisWeight(c2);
                float3 y3 = ashfoxPostRgbToYCoCg(c3); float k3 = ashfoxPostKarisWeight(c3);
                m1 += y0 * k0 + y1 * k1 + y2 * k2 + y3 * k3;
                m2 += y0 * y0 * k0 + y1 * y1 * k1 + y2 * y2 * k2 + y3 * y3 * k3;
                wSum += k0 + k1 + k2 + k3;
                minY = min(minY, min(min(y0, y1), min(y2, y3)));
                maxY = max(maxY, max(max(y0, y1), max(y2, y3)));
                float3 mu = m1 / max(wSum, 1e-4);
                float3 sigma = sqrt(max(m2 / max(wSum, 1e-4) - mu * mu, float3(0.0, 0.0, 0.0)));
                float3 boxMin = max(minY, mu - sigma * 1.25);
                float3 boxMax = min(maxY, mu + sigma * 1.25);
                float4 vel = tex2D(_AshfoxVelocityTex, bestUv);
                float2 prevUv = i.uv + vel.xy;
                int oob = (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) ? 1 : 0;
                float4 hist = oob == 0 ? tex2D(_AshfoxTaaHistoryTex, prevUv) : float4(curr, currDepth);
                float4 expState = tex2D(_AshfoxExposureTex, float2(0.5, 0.5));
                float alpha = ashfoxPostTaaAlpha(_AshfoxTaaAlpha, vel.b, vel.a, hist.a, currDepth, expState.a, expState.b, _AshfoxHistoryValid, oob);
                return float4(ashfoxPostTaaResolve(curr, hist.rgb, boxMin, boxMax, alpha), currDepth);
            }
            ENDHLSL
        }
    }
}
