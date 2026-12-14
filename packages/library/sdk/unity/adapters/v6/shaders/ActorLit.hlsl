    SubShader
    {
        Tags { "RenderPipeline"="UniversalPipeline" "Queue"="AlphaTest" "RenderType"="TransparentCutout" }
        Cull [_Cull]
        HLSLINCLUDE
        // @ashfox:lighting
        // @ashfox:actor-input
        struct Vertex
        {
            float4 vertex : POSITION;
            float3 normal : NORMAL;
            float4 tangent : TANGENT;
            float4 color : COLOR;
            float2 uv : TEXCOORD0;
            float2 uv1 : TEXCOORD1;
            float4 lightSt : TEXCOORD5;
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
            o.vertexLights = VertexLighting(o.worldPos, o.normal);
            return o;
        }
        half4 Base(Pixel i)
        {
            half4 c = tex2D(_MainTex, ActorTextureUv(i.uv, _MainTex_ST, _MainTex_ActorUv)) * _Color;
            if (_ActorMaterial < 0.5 || _ActorVertexColor > 0.5) c *= i.color;
            if (_ActorMaterial > 0.5 ? _AlphaClip > 0.5 : _IsOpaque < 0.5) clip(c.a - _Cutoff);
            return c;
        }
            // @ashfox:ssr-receiver
            float3 LitNormal(Pixel i)
            {
                float3 n = normalize(i.normal);
                if (_ActorMaterial > 0.5 && _ActorHasNormalMap < 0.5) return n;
                float2 uv = ActorTextureUv(i.uv, _BumpMap_ST, _BumpMap_ActorUv);
                half4 packed = tex2D(_BumpMap, uv);
                half3 tangentNormal = _ActorGltfPbr > 0.5 ? UnpackNormalRGB(packed, _BumpScale) : UnpackNormalScale(packed, _BumpScale);
                if (dot(i.tangent.xyz, i.tangent.xyz) < 1e-6) return n;
                float3 t = normalize(i.tangent.xyz);
                return normalize(TransformTangentToWorld(tangentNormal, half3x3(t, cross(n,t)*i.tangent.w, n)));
            }

            void PrepareLit(Pixel i, out InputData data, out SurfaceData surface)
            {
                UNITY_SETUP_INSTANCE_ID(i);
                half4 c = Base(i);
                bool actor = _ActorMaterial > 0.5;
                bool gltf = _ActorGltfPbr > 0.5;
                float2 mr = ActorTextureUv(i.uv, _MetallicGlossMap_ST, _MetallicGlossMap_ActorUv);
                half4 mg = !actor || _ActorHasMetallicMap > 0.5 ? tex2D(_MetallicGlossMap, mr) : 1;
                if (actor && _ActorSmoothnessAlbedo > 0.5) mg.a = c.a;
                float metallic = (gltf ? mg.b : mg.r) * _Metallic;
                float rough = gltf ? mg.g * _ActorRoughness : 1 - mg.a * _Glossiness;
                float3 albedo = c.rgb;
                float3 n = LitNormal(i);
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
                surface.albedo = albedo;
                surface.alpha = c.a;
                surface.metallic = metallic;
                surface.smoothness = saturate(1-rough);
                half4 ao = tex2D(_OcclusionMap, ActorTextureUv(i.uv, _OcclusionMap_ST, _OcclusionMap_ActorUv));
                surface.occlusion = lerp(1, gltf ? ao.r : ao.g, _OcclusionStrength);
                surface.emission = tex2D(_EmissionMap, ActorTextureUv(i.uv, _EmissionMap_ST, _EmissionMap_ActorUv)).rgb * _EmissionColor.rgb;
                if (!actor || _BakedStructure > 0.5) surface.emission += i.bake.a * _AshfoxBlockLight.rgb;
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
                return float4(data.normalWS, ashfoxSsrReceiverWeight(1 - surface.smoothness, data.normalWS.y));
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
            half4 ShadowFragment(Pixel i) : SV_Target { UNITY_SETUP_INSTANCE_ID(i); return Base(i); }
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
                Base(i);
                return AshfoxDepth(AshfoxDelta(i.worldPos));
            }
            ENDHLSL
        }
    }
