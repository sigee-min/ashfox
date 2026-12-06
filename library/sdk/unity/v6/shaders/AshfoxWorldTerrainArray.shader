Shader "Ashfox/WorldTerrainArray"
{
    Properties
    {
        _BaseArr ("Base Texture2DArray", 2DArray) = "" {}
        _OrmhArr ("ORMH Texture2DArray", 2DArray) = "" {}
        _NormArr ("Normal Texture2DArray", 2DArray) = "" {}
        _AoLut ("AO LUT", 2D) = "white" {}
        _PomScale ("POM Height Scale", Range(0, 0.1)) = 0.035
        _PomFadeStart ("POM Fade Start", Float) = 8.0
        _PomFadeEnd ("POM Fade End", Float) = 16.0
        _MacroScales ("Macro Scales (24m, 96m)", Vector) = (24.0, 96.0, 0.0, 0.0)
    }
    SubShader
    {
        Tags { "RenderType"="Opaque" }
        Pass
        {
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #pragma target 4.5
            #include "UnityCG.cginc"
            // @ashfox:tuning

            UNITY_DECLARE_TEX2DARRAY(_BaseArr);
            UNITY_DECLARE_TEX2DARRAY(_OrmhArr);
            UNITY_DECLARE_TEX2DARRAY(_NormArr);
            sampler2D _AoLut;
            int _OrientMaskLo;
            int _OrientMaskHi;
            float _AshfoxPomEnable;
            float _PomScale;
            float _PomFadeStart;
            float _PomFadeEnd;
            float4 _MacroScales;

            struct appdata { float4 vertex : POSITION; float3 normal : NORMAL; float4 tangent : TANGENT; float2 uv : TEXCOORD0; float2 uv1 : TEXCOORD1; };
            struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float2 uv1 : TEXCOORD1; float3 worldPos : TEXCOORD2; float3 worldNorm : TEXCOORD3; float3 tView : TEXCOORD4; };

            float ashfoxCellHash(float2 c) { return frac(sin(dot(c, float2(127.1, 311.7))) * 43758.5453123); }
            float ashfoxSmoothNoise(float2 p)
            {
                float2 i = floor(p); float2 fr = frac(p);
                float2 u = fr * fr * (3.0 - 2.0 * fr);
                return lerp(lerp(ashfoxCellHash(i), ashfoxCellHash(i + float2(1.0, 0.0)), u.x), lerp(ashfoxCellHash(i + float2(0.0, 1.0)), ashfoxCellHash(i + float2(1.0, 1.0)), u.x), u.y);
            }
            float2x2 ashfoxCellDihedral(float2 cell)
            {
                int idx = (int)floor(ashfoxCellHash(cell) * 8.0) & 7;
                int rot = idx & 3;
                float2x2 r = float2x2(1.0, 0.0, 0.0, 1.0);
                if (rot == 1) r = float2x2(0.0, -1.0, 1.0, 0.0);
                else if (rot == 2) r = float2x2(-1.0, 0.0, 0.0, -1.0);
                else if (rot == 3) r = float2x2(0.0, 1.0, -1.0, 0.0);
                return (idx & 4) != 0 ? mul(r, float2x2(-1.0, 0.0, 0.0, 1.0)) : r;
            }
            float2 ashfoxOrientUv(float2 uv, float2 cell, float2x2 rotMat, bool doOrient)
            {
                float2 localUv = uv - cell;
                return doOrient ? (mul(rotMat, localUv - 0.5) + 0.5) : localUv;
            }

            v2f vert(appdata v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.uv;
                o.uv1 = v.uv1;
                o.worldPos = mul(unity_ObjectToWorld, v.vertex).xyz;
                float3 wn = UnityObjectToWorldNormal(v.normal);
                o.worldNorm = wn;
                float3 wt = UnityObjectToWorldDir(v.tangent.xyz);
                float3 wb = cross(wn, wt) * v.tangent.w;
                float3 wv = normalize(_WorldSpaceCameraPos - o.worldPos);
                o.tView = float3(dot(wv, wt), dot(wv, wb), max(abs(dot(wv, wn)), 0.25));
                return o;
            }

            float2 ashfoxPomArrUv(float2 baseUv, float2 ddxUv, float2 ddyUv, float3 tView, float dist, float layer, float2 cell, float2x2 rotMat, bool doOrient)
            {
                float fade = 1.0 - smoothstep(_PomFadeStart, _PomFadeEnd, dist);
                if (_AshfoxPomEnable < 0.5 || fade <= 0.002) return baseUv;
                float layers = lerp(4.0, 6.0, 1.0 - saturate(abs(tView.z)));
                float layerDepth = 1.0 / layers;
                float curLayer = 0.0;
                float2 deltaUv = ((tView.xy / tView.z) * (_PomScale * fade)) / layers;
                float2 rDdx = doOrient ? mul(rotMat, ddxUv) : ddxUv;
                float2 rDdy = doOrient ? mul(rotMat, ddyUv) : ddyUv;
                float texW, texH, texElems;
                _OrmhArr.GetDimensions(texW, texH, texElems);
                float2 dxPx = rDdx * float2(texW, texH);
                float2 dyPx = rDdy * float2(texW, texH);
                float mipLevel = max(0.0, 0.5 * log2(max(max(dot(dxPx, dxPx), dot(dyPx, dyPx)), 1e-6)));
                float2 curUv = baseUv;
                float curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(ashfoxOrientUv(curUv, cell, rotMat, doOrient), layer), mipLevel).a;
                for (int k = 0; k < 6; k++)
                {
                    if ((float)k >= layers || curLayer >= curH) break;
                    curUv -= deltaUv;
                    curLayer += layerDepth;
                    curH = 1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(ashfoxOrientUv(curUv, cell, rotMat, doOrient), layer), mipLevel).a;
                }
                float2 prevUv = curUv + deltaUv;
                float afterH = curH - curLayer;
                float beforeH = (1.0 - _OrmhArr.SampleLevel(sampler_OrmhArr, float3(ashfoxOrientUv(prevUv, cell, rotMat, doOrient), layer), mipLevel).a) - (curLayer - layerDepth);
                float denom = beforeH - afterH;
                float w = saturate(-afterH / max(denom, 0.0001));
                return baseUv + clamp(lerp(curUv, prevUv, w) - baseUv, float2(-0.02, -0.02), float2(0.02, 0.02));
            }

            fixed4 frag(v2f i) : SV_Target
            {
                float layer = clamp(floor(i.uv1.y * 255.0 + 0.5), 0.0, 63.0);
                float dist = length(_WorldSpaceCameraPos - i.worldPos);
                bool farTier = dist > ASHFOX_POM_MID_TIER_MAX_M;
                int li = (int)layer;
                uint maskW = li < 32 ? (uint)_OrientMaskLo : (uint)_OrientMaskHi;
                bool doOrient = !farTier && (((maskW >> (li & 31)) & 1u) != 0u) && (abs(i.worldNorm.y) > 0.6);
                float2 cell = floor(i.uv + 1e-4);
                float2x2 rotMat = doOrient ? ashfoxCellDihedral(cell) : float2x2(1.0, 0.0, 0.0, 1.0);
                float2 ddxUv = ddx(i.uv); float2 ddyUv = ddy(i.uv);
                float2 pomUv = (_AshfoxPomEnable > 0.5 && dist <= _PomFadeEnd) ? ashfoxPomArrUv(i.uv, ddxUv, ddyUv, i.tView, dist, layer, cell, rotMat, doOrient) : i.uv;
                float2 sampleUv = ashfoxOrientUv(pomUv, cell, rotMat, doOrient);
                float2 gX = doOrient ? mul(rotMat, ddxUv) : ddxUv;
                float2 gY = doOrient ? mul(rotMat, ddyUv) : ddyUv;
                fixed4 col = _BaseArr.SampleGrad(sampler_BaseArr, float3(sampleUv, layer), gX, gY);
                float4 ormh = _OrmhArr.SampleGrad(sampler_OrmhArr, float3(sampleUv, layer), gX, gY);
                if (!farTier)
                {
                    float3 mapN = _NormArr.SampleGrad(sampler_NormArr, float3(sampleUv, layer), gX, gY).xyz * 2.0 - 1.0;
                    if (doOrient) mapN.xy = mul(transpose(rotMat), mapN.xy);
                    col.rgb *= saturate(0.85 + 0.15 * mapN.z);
                }
                float m24 = ashfoxSmoothNoise(i.worldPos.xz / max(_MacroScales.x, 1.0) + i.worldPos.y * 0.015) * 2.0 - 1.0;
                float m96 = ashfoxSmoothNoise(i.worldPos.xz / max(_MacroScales.y, 1.0) + float2(17.3, 9.1)) * 2.0 - 1.0;
                float macro = clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
                float3 macroTint = lerp(float3(0.97, 0.99, 1.02), float3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
                float skyAo = tex2D(_AoLut, float2(i.uv1.x, 0.5)).r * lerp(1.0, ormh.r, 0.55);
                col.rgb *= (1.0 + 0.07 * macro) * macroTint * lerp(0.55, 1.0, skyAo);
                return col;
            }
            ENDHLSL
        }
    }
}
