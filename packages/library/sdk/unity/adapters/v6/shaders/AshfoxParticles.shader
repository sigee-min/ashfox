Shader "Ashfox/Particles"
{
    Properties { _DstBlend("Destination blend", Float) = 10 }
    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="Transparent" "RenderType"="Transparent" }
        Pass
        {
            Tags { "LightMode"="UniversalForward" }
            ZWrite Off
            Cull Off
            Blend SrcAlpha [_DstBlend]
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex Vert
            #pragma fragment Frag
            #pragma multi_compile_instancing
            #pragma multi_compile_local _ ASHFOX_ELEMENT ASHFOX_BURST
            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE _MAIN_LIGHT_SHADOWS_SCREEN
            #pragma multi_compile_fragment _ _SHADOWS_SOFT
            #pragma multi_compile _ _ADDITIONAL_LIGHTS
            #pragma multi_compile _ _FORWARD_PLUS _CLUSTER_LIGHT_LOOP
            #pragma multi_compile_fragment _ _ADDITIONAL_LIGHT_SHADOWS
            // @ashfox:point-light
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/DeclareDepthTexture.hlsl"
            // @ashfox:generated-start particleSurface
            // Generated from packages/library/sdk/shader-core/particleSurface.core.glsl (hlsl); do not edit.
            float3 ashfoxSplashNormal(float dx, float dz, float span) {
              return normalize(float3(-dx, span, -dz));
            }

            float ashfoxDepthFade(float gap, float width) {
              if (width > 0.0) { return smoothstep(0.0, width, gap); }
              return step(0.0, gap);
            }
            // @ashfox:generated-end particleSurface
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
            // @ashfox:generated-start particles
            // Generated from packages/library/sdk/shader-core/particles.core.glsl (hlsl); do not edit.
            // Pure stateless ambient particle simulation kernels; requires noise.
            float4 ashfoxParticleHash4(float emitterSeed, float instanceId, float cycle) {
              float2 base = float2(
                emitterSeed * 13.71 + cycle * 3.17,
                instanceId * 0.61803399 + emitterSeed * 5.23
              );
              float h0 = ashfoxHash21(base);
              float h1 = ashfoxHash21(base + float2(19.31, 7.13));
              float h2 = ashfoxHash21(base + float2(37.73, 23.41));
              float h3 = ashfoxHash21(base + float2(61.19, 43.87));
              return float4(h0, h1, h2, h3);
            }

            // Stateless lifetime phase: returns (phase01, ageSeconds, cycleIndex).
            float3 ashfoxParticlePhase(float time, float lifetime, float phaseSeed) {
              float safeLife = max(lifetime, 0.05);
              float raw = time / safeLife + phaseSeed;
              float cycle = floor(raw);
              float phase = frac(raw);
              return float3(phase, phase * safeLife, cycle);
            }

            // Closed-form displacement under buoyancy, linear drag, initial velocity, and wind advection.
            float3 ashfoxParticleIntegrate(float3 initVel, float3 windVel, float buoyancy, float drag, float age) {
              float t = max(age, 0.0);
              float k = max(drag, 0.0);
              float x = k * t;
              float d1 = t * (1.0 - 0.5 * x + x * x * 0.1666667);
              float d2 = t * t * (0.5 - x * 0.1666667 + x * x * 0.0416667);
              if (x > 0.001) {
                float decay = 1.0 - exp(-x);
                d1 = decay / k;
                d2 = (x - decay) / (k * k);
              }
              float3 velDisp = initVel * d1 + windVel * max(t - d1, 0.0);
              return velDisp + float3(0.0, buoyancy * d2, 0.0);
            }

            // Divergence-free curl turbulence offset sampled from pure value noise.
            float3 ashfoxParticleCurl(float3 pos, float time, float curlFreq, float curlStrength, float age) {
              if (curlStrength <= 0.0 || age <= 0.0) {
                return ((float3)(0.0));
              }
              float eps = 0.25;
              float3 p = pos * curlFreq + float3(time * 0.31, time * 0.19, time * 0.27);
              float nXyP = ashfoxValueNoise(p.xy + float2(0.0, eps));
              float nXyM = ashfoxValueNoise(p.xy - float2(0.0, eps));
              float nXzP = ashfoxValueNoise(p.xz + float2(eps, 0.0));
              float nXzM = ashfoxValueNoise(p.xz - float2(eps, 0.0));
              float nYzP = ashfoxValueNoise(p.yz + float2(0.0, eps));
              float nYzM = ashfoxValueNoise(p.yz - float2(0.0, eps));
              float inv2e = 0.5 / eps;
              float3 curl = float3(
                (nYzP - nYzM) - (nXzP - nXzM),
                (nXzP - nXzM) - (nXyP - nXyM),
                (nXyP - nXyM) - (nYzP - nYzM)
              ) * inv2e;
              float env = saturate(age * 0.85);
              return curl * (curlStrength * env);
            }

            // Linear size interpolation over normalized particle life.
            float ashfoxParticleSize(float sizeStart, float sizeEnd, float phase) {
              float p = saturate(phase);
              return max(lerp(sizeStart, sizeEnd, p), 0.0);
            }

            // Linear colour and smooth birth/death alpha envelope over normalized particle life.
            float4 ashfoxParticleColor(
              float3 colorStart,
              float3 colorEnd,
              float alphaStart,
              float alphaEnd,
              float phase
            ) {
              float p = saturate(phase);
              float fadeIn = smoothstep(0.0, 0.1, p);
              float fadeOut = 1.0 - smoothstep(0.85, 1.0, p);
              float3 rgb = lerp(colorStart, colorEnd, p);
              float alpha = saturate(lerp(alphaStart, alphaEnd, p) * fadeIn * fadeOut);
              return float4(rgb, alpha);
            }
            // @ashfox:generated-end particles

            struct ParticleSource
            {
                float4 origin, extent, start, end, physics, motion, appearance;
            };
            StructuredBuffer<ParticleSource> _Sources;
            StructuredBuffer<uint2> _Slots;
            TEXTURE2D(_OcclusionMap);
            SAMPLER(sampler_OcclusionMap);
            float4x4 _Root;
            float4 _Eye, _Motion, _Fade, _Flags, _Grid;
            uint _Shape, _Offset;

            struct Varyings
            {
                float4 pos : SV_POSITION;
                float3 world : TEXCOORD0;
                float4 tint : TEXCOORD1;
                float2 uv : TEXCOORD2;
                float3 shading : TEXCOORD3;
            };

            float Roof(float2 uv)
            {
                return SAMPLE_TEXTURE2D_LOD(_OcclusionMap, sampler_OcclusionMap, uv, 0).r;
            }

            float3 Weather(float mode, float3 hash, float3 delta, inout float alpha)
            {
                // Wrap in world space with positive modulo matching ashfoxWeatherOffset across engines.
                float3 box = float3(30, 20, 30);
                float3 rel = hash * box + delta - (_Eye.xyz - box * 0.5);
                float3 center = (_Eye.xyz - box * 0.5) + (rel - box * floor(rel / box));
                float2 uv = (center.xz - _Grid.xy) / _Grid.z;
                float top = Roof(uv);
                float height = center.y;
                if (mode == 3)
                {
                    float2 d = float2(_Grid.w / _Grid.z, 0);
                    float4 edges = float4(Roof(uv + d), Roof(uv - d), Roof(uv + d.yx), Roof(uv - d.yx));
                    if (!isfinite(top) || any(abs(edges - top) > _Grid.w)) alpha = 0;
                    height = (isfinite(top) ? top : 0) + delta.y;
                }
                if (height < top + 0.05) alpha = 0;
                return float3(_Grid.x + uv.x * _Grid.z, height, _Grid.y + uv.y * _Grid.z);
            }

            TEXTURE2D(_EffectKeys);
            TEXTURE2D(_EffectMap);
            SAMPLER(sampler_EffectMap);
            float4 _EffectGrid, _EffectTint, _EffectMap_TexelSize;
            float _EffectTime;
            float4 ashfoxKey(int i) {
                int w = (int)_EffectGrid.w;
                return LOAD_TEXTURE2D(_EffectKeys, int2(i % w, i / w));
            }
            // @ashfox:generated-start effect
            // Generated from packages/library/sdk/shader-core/effect.core.glsl (hlsl); do not edit.
            // Bindings fetch immutable RGBA32F keys. Only clip time changes during playback.
            float3 ashfoxTrack(int lo, int stopIndex, float t, out float3 velocity) {
              int hi = stopIndex - 1;
              while (hi - lo > 1) {
                int mid = (lo + hi) / 2;
                if (ashfoxKey(mid).w <= t) lo = mid;
                else hi = mid;
              }
              float4 a = ashfoxKey(lo);
              float4 b = ashfoxKey(hi);
              velocity = b.xyz - a.xyz;
              return lerp(a.xyz, b.xyz, clamp((t - a.w) / max(1e-7, b.w - a.w), 0.0, 1.0));
            }

            float ashfoxEase(float t, float code) {
              if (code == 1.0) return t * t;
              if (code == 2.0) return t * (2.0 - t);
              if (code == 3.0) return smoothstep(0.0, 1.0, t);
              if (code == 4.0) return pow(t, 0.38);
              return t;
            }

            float ashfoxOpacity(float age, int count) {
              if (count == 0) return 1.0;
              float3 a = ashfoxKey(2).xyz;
              for (int i = 1; i < count; i++) {
                float3 b = ashfoxKey(i + 2).xyz;
                if (age <= b.x) {
                  float t = clamp((age - a.x) / max(1e-7, b.x - a.x), 0.0, 1.0);
                  return lerp(a.y, b.y, ashfoxEase(t, b.z));
                }
                a = b;
              }
              return a.y;
            }

            float4 ashfoxEffect(float clockTime, int slot, out float3 center, out float2 extent, out float3 velocity, out float phase, out float roll) {
              roll = 0.0;
              float4 header = ashfoxKey(0);
              int count = int(header.z);
              if (header.w == 0.0) {
                center = float3(0.0, 0.0, 0.0);
                extent = float2(0.0, 0.0);
                velocity = center;
                phase = clamp((clockTime - header.x) / max(1e-7, header.y - header.x), 0.0, 1.0);
                float alpha = clockTime >= header.x && clockTime <= header.y ? ashfoxOpacity(phase, count) : 0.0;
                return float4(1.0, 1.0, 1.0, alpha);
              }
              int index = 2 + count + slot * 2;
              float4 row = ashfoxKey(index);
              float life = ashfoxKey(index + 1).x - row.w;
              float t = header.x > 0.0 ? fmod(clockTime, header.x) : clockTime;
              float age = t - row.w;
              if (age < 0.0) age += header.x;
              phase = clamp(age / max(1e-7, life), 0.0, 1.0);
              roll = age * ashfoxKey(index + 1).y;
              float colorKey = phase * float(count - 1);
              int i = int(colorKey);
              float3 rgb = lerp(ashfoxKey(i + 2).rgb, ashfoxKey(min(i + 1, count - 1) + 2).rgb, frac(colorKey));
              float3 unused;
              center = ashfoxTrack(int(row.x), int(row.y), t, velocity) * header.w;
              extent = ashfoxTrack(int(row.y), int(row.z), t, unused).xy * (0.5 * header.w);
              return float4(rgb, age >= 0.0 && age < life ? 1.0 : 0.0);
            }

            float2 ashfoxStreak(float2 dir, float2 p, float roll) {
              p = cos(roll) * p + sin(roll) * float2(-p.y, p.x);
              float2 up = length(dir) > 0.00001 ? normalize(dir) : float2(0.0, 1.0);
              return up * p.y + float2(up.y, -up.x) * p.x;
            }
            // @ashfox:generated-end effect
            float4 Cell(float f, float2 uv)
            {
                float2 margin = 0.5 * _EffectGrid.xy * _EffectMap_TexelSize.xy;
                float2 origin = float2(fmod(f,_EffectGrid.x), _EffectGrid.y - 1 - floor(f/_EffectGrid.x));
                return SAMPLE_TEXTURE2D(_EffectMap, sampler_EffectMap, (origin+clamp(uv,margin,1-margin))/_EffectGrid.xy);
            }

            Varyings Vert(uint vertex : SV_VertexID, uint instance : SV_InstanceID
                #ifdef ASHFOX_ELEMENT
                , float3 position : POSITION, float2 texcoord : TEXCOORD0
                #endif
            )
            {
                static const float2 corners[6] = {float2(-1,-1),float2(1,-1),float2(1,1),
                    float2(-1,-1),float2(1,1),float2(-1,1)};
                Varyings o;
                o.uv = corners[vertex % 6];
                #if defined(ASHFOX_ELEMENT) || defined(ASHFOX_BURST)
                float3 center,velocity; float2 extent; float phase;
                float roll;
                o.tint = ashfoxEffect(_EffectTime,instance,center,extent,velocity,phase, roll);
                #ifdef ASHFOX_ELEMENT
                o.world = TransformObjectToWorld(position);
                o.uv = texcoord;
                #else
                float2 p = ashfoxStreak(mul((float3x3)UNITY_MATRIX_V,mul((float3x3)_Root,velocity)).xy,o.uv*extent, roll);
                o.world = mul(_Root,float4(center,1)).xyz + (UNITY_MATRIX_V[0].xyz*p.x+UNITY_MATRIX_V[1].xyz*p.y)*length(mul((float3x3)_Root,float3(0,1,0)));
                o.uv = o.uv*0.5+0.5;
                #endif
                o.shading = float3(phase,0,0.08);
                #else
                uint2 slot = _Slots[_Offset + instance];
                ParticleSource p = _Sources[slot.x];
                float seed = p.origin.w;
                float phaseSeed = ashfoxParticleHash4(seed, slot.y, 0).w;
                float3 life = ashfoxParticlePhase(_Motion.x, p.extent.w, phaseSeed);
                float4 rnd = ashfoxParticleHash4(seed, slot.y, life.z);
                float3 spawn = p.origin.xyz + (rnd.xyz * 2 - 1) * p.extent.xyz;
                float3 velocity = float3((rnd.x - 0.5) * 2 * p.motion.y, p.motion.x, (rnd.z - 0.5) * 2 * p.motion.y);
                float3 wind = float3(_Motion.y * p.physics.z, 0, 0);
                float3 delta = ashfoxParticleIntegrate(velocity, wind, p.physics.x, p.physics.y, life.y);
                delta += ashfoxParticleCurl(spawn + rnd.xyz, _Motion.x, _Motion.z, p.physics.w, life.y);
                float size = ashfoxParticleSize(p.motion.z, p.motion.w, life.x);
                o.tint = ashfoxParticleColor(p.start.rgb, p.end.rgb, p.start.a, p.end.a, life.x);
                float mode = p.appearance.w;
                float3 center = spawn + delta;
                if (mode == 1 || mode == 2)
                {
                    float3 fall = float3(wind.x, mode == 1 ? -14 : -2, 0);
                    o.tint.a = p.start.a;
                    center = Weather(mode, ashfoxParticleHash4(seed, slot.y, 0).xyz, fall * _Motion.x, o.tint.a);
                }
                else if (mode == 3) center = Weather(mode, rnd.xyz, delta, o.tint.a);
                float farM = min(_Motion.w, _Fade.w);
                o.tint.a *= 1 - smoothstep(min(_Fade.z, farM * 0.9), farM, distance(center, _Eye.xyz));
                float3 right = UNITY_MATRIX_V[0].xyz, up = UNITY_MATRIX_V[1].xyz;
                if (mode == 3) {
                    float2 uv = (center.xz - _Grid.xy) / _Grid.z;
                    float2 d = float2(_Grid.w / _Grid.z, 0);
                    float dx = Roof(uv+d)-Roof(uv-d), dz = Roof(uv+d.yx)-Roof(uv-d.yx);
                    float3 tangent = normalize(float3(2*_Grid.w,dx,0));
                    right = normalize(mul((float3x3)_Root,tangent));
                    up = normalize(mul((float3x3)_Root,cross(ashfoxSplashNormal(dx,dz,2*_Grid.w),tangent)));
                } else if (mode == 1) {
                    up = normalize(float3(-wind.x,14,0));
                    right = normalize(cross(UNITY_MATRIX_V[2].xyz,up)+right*0.0001);
                    o.uv.y *= 12;
                }
                o.world = mul(_Root,float4(center,1)).xyz + (right*o.uv.x+up*o.uv.y)*size*0.5;
                if(mode==1)o.uv.y/=12;
                o.shading = p.appearance.xyz;
                #endif
                o.pos = TransformWorldToHClip(o.world);
                return o;
            }

            half3 Illumination(float3 world, float2 uv)
            {
                Light sun = GetMainLight(TransformWorldToShadowCoord(world));
                half3 energy = SampleSH(half3(0,1,0)) + sun.color * sun.shadowAttenuation * sun.distanceAttenuation;
                #if defined(_ADDITIONAL_LIGHTS)
                    InputData inputData = (InputData)0;
                    inputData.positionWS = world;
                    inputData.normalizedScreenSpaceUV = uv;
                    uint count = GetAdditionalLightsCount();
                    LIGHT_LOOP_BEGIN(count)
                        Light lamp = AshfoxAdditional(lightIndex, world, half4(1,1,1,1));
                        energy += lamp.color * lamp.distanceAttenuation * lamp.shadowAttenuation;
                    LIGHT_LOOP_END
                #endif
                return energy;
            }

            half4 Frag(Varyings input) : SV_Target
            {
                float2 uv = GetNormalizedScreenSpaceUV(input.pos);
                #if defined(ASHFOX_ELEMENT) || defined(ASHFOX_BURST)
                float f = input.shading.x*(_EffectGrid.z-1);
                input.tint *= lerp(Cell(floor(f),input.uv),Cell(ceil(f),input.uv),frac(f))*float4(_EffectTint.rgb,1);
                float gap = LinearEyeDepth(SampleSceneDepth(uv),_ZBufferParams)+TransformWorldToView(input.world).z;
                input.tint.a *= ashfoxDepthFade(gap,input.shading.z);
                return input.tint;
                #else
                input.tint *= SAMPLE_TEXTURE2D(_EffectMap,sampler_EffectMap,(float2(0.5,0.5+_Shape)+input.uv*0.46875)*float2(1,0.25));
                if (_Flags.x > 0 && input.shading.z > 0)
                {
                    float scene = LinearEyeDepth(SampleSceneDepth(uv), _ZBufferParams);
                    float depth = -TransformWorldToView(input.world).z;
                    input.tint.a *= ashfoxDepthFade(scene-depth,input.shading.z) * smoothstep(_Fade.x, _Fade.y, depth);
                }
                half3 light = 1;
                if (_Flags.y * input.shading.x > 0) light = Illumination(input.world, uv);
                return half4(input.tint.rgb * (light + input.shading.y), input.tint.a);
                #endif
            }
            ENDHLSL
        }
    }
}
