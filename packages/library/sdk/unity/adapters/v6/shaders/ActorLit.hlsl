    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull [_Cull]
        HLSLINCLUDE
        // @ashfox:lighting
        // @ashfox:actor-input
        TEXTURE2D(_AshfoxGiPacked); SAMPLER(sampler_AshfoxGiPacked);
        float4 _AshfoxGiAtlasSize;
        float _AshfoxGiReady;
        float4 _AshfoxGiGrid;
        float4 _AshfoxGiOrigin;
        float4x4 _AshfoxGiInvWorld;
        float4 _AshfoxGiBrickKeys[64];

        float4 ashfoxSampleVoxelGi(float3 worldPos)
        {
            int count = (int)(_AshfoxGiOrigin.w + 0.5);
            if (_AshfoxGiReady <= 0.5 || count <= 0) return float4(0.0, 0.0, 0.0, 0.0);
            float core = max(_AshfoxGiGrid.x, 1.0);
            float halo = max(_AshfoxGiGrid.y, 0.0);
            float stride = core + halo * 2.0;
            float scale = max(_AshfoxGiGrid.z, 0.0001);
            float cols = max(_AshfoxGiGrid.w, 1.0);
            float3 localPos = mul(_AshfoxGiInvWorld, float4(worldPos, 1.0)).xyz;
            localPos.x = -localPos.x;
            float3 cellF = (localPos - _AshfoxGiOrigin.xyz) / scale;
            float3 brickF = floor(cellF / core);
            float slot = -1.0;
            for (int bi = 0; bi < 64; bi++)
            {
                if (bi >= count) break;
                float4 entry = _AshfoxGiBrickKeys[bi];
                float3 d = entry.xyz - brickF;
                if (dot(d, d) < 0.25) { slot = entry.w; break; }
            }
            if (slot < -0.5) return float4(0.0, 0.0, 0.0, 0.0);
            float3 lc = floor(cellF - brickF * core) + halo;
            if (lc.x < 0.0 || lc.x >= stride || lc.y < 0.0 || lc.y >= stride || lc.z < 0.0 || lc.z >= stride) return float4(0.0, 0.0, 0.0, 0.0);
            float sliceW = stride * stride;
            float2 tc = float2(fmod(slot, cols) * sliceW + lc.y * stride + lc.x, floor(slot / cols) * stride + lc.z);
            float2 atlasSz = max(_AshfoxGiAtlasSize.xy, float2(1.0, 1.0));
            if (tc.x < 0.0 || tc.x >= atlasSz.x || tc.y < 0.0 || tc.y >= atlasSz.y) return float4(0.0, 0.0, 0.0, 0.0);
            return SAMPLE_TEXTURE2D_LOD(_AshfoxGiPacked, sampler_AshfoxGiPacked, (tc + float2(0.5, 0.5)) / atlasSz, 0.0);
        }
        struct Vertex
        {
            float4 vertex : POSITION;
            float3 normal : NORMAL;
            float4 tangent : TANGENT;
            float4 color : COLOR;
            float2 uv : TEXCOORD0;
            float2 uv1 : TEXCOORD1;
            float4 lightSt : TEXCOORD5;
            float4 skyEdge : TEXCOORD7;
            float atlasSlot : TEXCOORD3;
            UNITY_VERTEX_INPUT_INSTANCE_ID
        };
        struct Pixel
        {
            float4 pos : SV_POSITION;
            float4 uv : TEXCOORD0;
            float3 worldPos : TEXCOORD1;
            float3 normal : TEXCOORD2;
            float4 tangent : TEXCOORD3;
            half4 color : COLOR;
            float4 bake : TEXCOORD4;
            half3 vertexLights : TEXCOORD5;
            float4 face : TEXCOORD6;
            nointerpolation float atlasSlot : TEXCOORD7;
            UNITY_VERTEX_INPUT_INSTANCE_ID
        };
        Pixel LitVertex(Vertex v)
        {
            UNITY_SETUP_INSTANCE_ID(v);
            Pixel o;
            UNITY_TRANSFER_INSTANCE_ID(v,o);
            // @ashfox:sway
            o.worldPos = TransformObjectToWorld(v.vertex.xyz);
            o.pos = TransformWorldToHClip(o.worldPos);
            o.normal = TransformObjectToWorldNormal(v.normal);
            o.tangent = float4(TransformObjectToWorldDir(v.tangent.xyz), v.tangent.w * GetOddNegativeScale());
            o.uv = float4(v.uv, v.uv1);
            o.color = v.color;
            o.bake = DecodeLight(v.lightSt);
            o.atlasSlot = v.atlasSlot;
            o.face = surfaceFace(v.lightSt.zw, v.skyEdge);
            o.vertexLights = VertexLighting(o.worldPos, o.normal);
            return o;
        }
        half4 Base(Pixel i, half4 texel)
        {
            half4 c = texel * _Color;
            if (_ActorMaterial < 0.5 || _ActorVertexColor > 0.5) c *= i.color;
            if (_ActorMaterial > 0.5 ? _AlphaClip > 0.5 : _IsOpaque < 0.5) clip(c.a - _Cutoff);
            return c;
        }
            float3 LitNormal(Pixel i, float2 dx, float2 dy)
            {
                float3 n = normalize(i.normal);
                if (_ActorMaterial > 0.5 && _ActorHasNormalMap < 0.5) return n;
                float2 uv = ActorTextureUv(i.uv, _BumpMap_ST, _BumpMap_ActorUv);
                half4 packed = _BakedStructure > 0.5 ? tex2Dgrad(_BumpMap, uv, dx * _BumpMap_ST.xy, dy * _BumpMap_ST.xy) : tex2D(_BumpMap, uv);
                half3 tangentNormal = _ActorGltfPbr > 0.5 ? UnpackNormalRGB(packed, _BumpScale) : UnpackNormalScale(packed, _BumpScale);
                if (dot(i.tangent.xyz, i.tangent.xyz) < 1e-6) return n;
                float3 t = normalize(i.tangent.xyz);
                return normalize(TransformTangentToWorld(tangentNormal, half3x3(t, cross(n,t)*i.tangent.w, n)));
            }

            void PrepareLit(Pixel i, out InputData data, out SurfaceData surface)
            {
                UNITY_SETUP_INSTANCE_ID(i);
                float layer = -1.0;
                uint4 kinds = 0;
                float4 d = 0;
                uint seed = 0u, mode = 0u;
                float2 dx = ddx(i.uv.xy), dy = ddy(i.uv.xy);
                if (_BakedStructure > 0.5 && surfaceCount > 0.0)
                    layer = surfaceAtlas(i.atlasSlot,i.uv.xy,i.worldPos,normalize(i.normal),i.face,dx,dy,d,kinds,seed,mode);
                bool atlas = layer >= 0.0;
                float2 uv = ActorTextureUv(i.uv, _MainTex_ST, _MainTex_ActorUv);
                half4 c = Base(i, atlas ? tex2Dgrad(_MainTex, uv, dx * _MainTex_ST.xy, dy * _MainTex_ST.xy) : tex2D(_MainTex, uv));
                bool actor = _ActorMaterial > 0.5;
                bool gltf = _ActorGltfPbr > 0.5;
                float2 mr = ActorTextureUv(i.uv, _MetallicGlossMap_ST, _MetallicGlossMap_ActorUv);
                half4 mg = !actor || _ActorHasMetallicMap > 0.5 ?
                    (atlas ? tex2Dgrad(_MetallicGlossMap, mr, dx * _MetallicGlossMap_ST.xy, dy * _MetallicGlossMap_ST.xy) : tex2D(_MetallicGlossMap, mr)) : 1;
                if (actor && _ActorSmoothnessAlbedo > 0.5) mg.a = c.a;
                float metallic = (gltf ? mg.b : mg.r) * _Metallic;
                float rough = gltf ? mg.g * _ActorRoughness : 1 - mg.a * _Glossiness;
                float3 albedo = c.rgb;
                float3 n = LitNormal(i, dx, dy);
                float4 optics = float4(0.04,0,0,1);
                if (layer >= 0.0)
                {
                    float4 offsets;
                    optics = surfaceFinish(i.worldPos,normalize(i.normal),distance(i.worldPos,_WorldSpaceCameraPos),layer,d,kinds,i.face,surfaceMacro(i.worldPos),albedo,rough,offsets);
                    float2 tilt = offsets.xy + offsets.zw;
                    float3 b = cross(normalize(i.normal),i.tangent.xyz)*i.tangent.w;
                    float2 old = float2(dot(n,i.tangent.xyz),dot(n,b));
                    tilt += surfaceNormal(old,seed,mode)-old;
                    n = normalize(n+i.tangent.xyz*tilt.x+b*tilt.y);
                    metallic = optics.x < 0.0 ? 1.0 : 0.0;
                }
                float exposure = actor ? _AshfoxEntitySkyExposure : UNITY_ACCESS_INSTANCED_PROP(AshfoxScatter, _AshfoxScatterSkyExposure);
                float wet = ashfoxWetSkyMask(exposure < 0 ? 1 : exposure, actor ? _AshfoxEntitySurfaceWetness : uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
                float puddle = actor ? 0 : ashfoxWetPuddleMask(wet,uAshfoxPuddleCoverage,ashfoxValueNoise(i.worldPos.xz * 0.35),n.y);
                ashfoxApplyWetnessPbr(albedo,rough,n,wet,puddle,(1-metallic)*0.75,
                    float4(ASHFOX_WET_POROSITY_DARKEN,ASHFOX_WET_ROUGHNESS_DROP,ASHFOX_WET_MIN_ROUGHNESS,ASHFOX_WET_NORMAL_FLATTEN));
                data = (InputData)0;
                data.positionWS = i.worldPos;
                data.positionCS = i.pos;
                data.normalWS = n;
                data.viewDirectionWS = GetWorldSpaceNormalizeViewDir(i.worldPos);
                data.shadowCoord = TransformWorldToShadowCoord(i.worldPos);
                data.normalizedScreenSpaceUV = GetNormalizedScreenSpaceUV(i.pos);
                data.vertexLighting = i.vertexLights;
                data.bakedGI = SampleSH(n) * (actor && _BakedStructure < 0.5 ? 1 : i.bake.rgb);
                data.shadowMask = 1;
                surface = (SurfaceData)0;
                surface.albedo = albedo * (1.0-metallic);
                surface.specular = lerp(optics.xxx,albedo,metallic);
                surface.clearCoatMask = optics.z;
                surface.clearCoatSmoothness = 1.0-optics.w;
                surface.alpha = c.a;
                surface.metallic = metallic;
                surface.smoothness = saturate(1-rough);
                float2 aoUv = ActorTextureUv(i.uv, _OcclusionMap_ST, _OcclusionMap_ActorUv);
                half4 ao = (atlas ? tex2Dgrad(_OcclusionMap, aoUv, dx * _OcclusionMap_ST.xy, dy * _OcclusionMap_ST.xy) : tex2D(_OcclusionMap, aoUv));
                surface.occlusion = lerp(1, gltf ? ao.r : ao.g, _OcclusionStrength);
                float2 emUv = ActorTextureUv(i.uv, _EmissionMap_ST, _EmissionMap_ActorUv);
                surface.emission = (atlas ? tex2Dgrad(_EmissionMap, emUv, dx * _EmissionMap_ST.xy, dy * _EmissionMap_ST.xy) : tex2D(_EmissionMap, emUv)).rgb * _EmissionColor.rgb;
                if (!actor || _BakedStructure > 0.5) surface.emission += i.bake.a * _AshfoxBlockLight.rgb;
                if (_AshfoxGiReady > 0.5)
                {
                    float4 ashfoxGi = ashfoxSampleVoxelGi(i.worldPos);
                    surface.emission += surface.albedo * ashfoxGi.rgb * ashfoxGi.a;
                }
            }
        ENDHLSL
        Pass
        {
            Tags { "LightMode"="UniversalForwardOnly" }
            Blend [_SrcBlend] [_DstBlend]
            ZWrite [_ZWrite]
            AlphaToMask [_AlphaToMask]
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex LitVertex
            #pragma fragment LitFragment
            #pragma multi_compile_instancing
            #pragma multi_compile _ _MAIN_LIGHT_SHADOWS _MAIN_LIGHT_SHADOWS_CASCADE _MAIN_LIGHT_SHADOWS_SCREEN
            #pragma multi_compile _ _ADDITIONAL_LIGHTS_VERTEX _ADDITIONAL_LIGHTS
            #pragma multi_compile_fragment _ _ADDITIONAL_LIGHT_SHADOWS
            #pragma multi_compile_fragment _ _SHADOWS_SOFT
            #pragma multi_compile_fragment _ _SCREEN_SPACE_OCCLUSION
            #pragma multi_compile _ _FORWARD_PLUS

            half4 LitFragment(Pixel i) : SV_Target
            {
                InputData data;
                SurfaceData surface;
                PrepareLit(i, data, surface);
                half4 lit = UniversalFragmentPBR(data, surface);
                if (_ActorPremultiply > 0.5) lit.rgb *= lit.a;
                return lit;
            }
            ENDHLSL
        }
        Pass
        {
            Name "DepthNormals"
            Tags { "LightMode"="DepthNormals" }
            ZWrite On
            AlphaToMask Off
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex LitVertex
            #pragma fragment Receiver
            #pragma multi_compile_instancing
            float4 Receiver(Pixel i) : SV_Target
            {
                InputData data;
                SurfaceData surface;
                PrepareLit(i, data, surface);
                return float4(data.normalWS, 0.0);
            }
            ENDHLSL
        }
        Pass
        {
            Tags { "LightMode"="ShadowCaster" }
            ColorMask 0 ZWrite On
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex ShadowVertex
            #pragma fragment ShadowFragment
            #pragma multi_compile_instancing
            #pragma multi_compile_vertex _ _CASTING_PUNCTUAL_LIGHT_SHADOW
            float3 _LightDirection, _LightPosition;
            Pixel ShadowVertex(Vertex v)
            {
                Pixel o = LitVertex(v);
                #if defined(_CASTING_PUNCTUAL_LIGHT_SHADOW)
                    float3 lightDir = normalize(_LightPosition - o.worldPos);
                #else
                    float3 lightDir = _LightDirection;
                #endif
                o.pos = TransformWorldToHClip(ApplyShadowBias(o.worldPos, o.normal, lightDir));
                return o;
            }
            half4 ShadowFragment(Pixel i) : SV_Target { UNITY_SETUP_INSTANCE_ID(i); return Base(i, tex2D(_MainTex, ActorTextureUv(i.uv, _MainTex_ST, _MainTex_ActorUv))); }
            ENDHLSL
        }
        Pass
        {
            Name "AshfoxPointDepth"
            Tags { "LightMode"="AshfoxPointDepth" }
            ZWrite Off ZTest Always
            Blend One One
            BlendOp Min
            HLSLPROGRAM
            #pragma target 4.5
            #pragma vertex PointVertex
            #pragma fragment PointFragment
            #pragma multi_compile_instancing
            // @ashfox:point-projection
            Pixel PointVertex(Vertex v)
            {
                Pixel o = LitVertex(v);
                o.pos = AshfoxProjectFace(AshfoxDelta(o.worldPos));
                return o;
            }
            float PointFragment(Pixel i) : SV_Target
            {
                UNITY_SETUP_INSTANCE_ID(i);
                Base(i, tex2D(_MainTex, ActorTextureUv(i.uv, _MainTex_ST, _MainTex_ActorUv)));
                return AshfoxDepth(AshfoxDelta(i.worldPos));
            }
            ENDHLSL
        }
    }
