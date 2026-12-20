Shader "Ashfox/VoxelGiPropagate"
{
    Properties
    {
        _SrcSh ("Source SH Slice", 2D) = "black" {}
        _GeomOpacity ("Geometry Opacity/Transmittance", 2D) = "black" {}
        _GeomAlbedo ("Geometry Linear Albedo", 2D) = "black" {}
        _AtlasSize ("Atlas Size", Vector) = (800, 80, 0, 0)
        _BrickStride ("Brick Stride", Float) = 10
        _ChannelSelector ("Channel Selector", Float) = 0
    }
    SubShader
    {
        Cull Off ZWrite Off ZTest Always
        Pass
        {
            CGPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"

            sampler2D _SrcSh;
            sampler2D _GeomOpacity;
            sampler2D _GeomAlbedo;
            float4 _AtlasSize;
            float _BrickStride;
            float _ChannelSelector;

            struct v2f
            {
                float4 pos : SV_POSITION;
                float2 uv : TEXCOORD0;
            };

            v2f vert(appdata_img v)
            {
                v2f o;
                o.pos = UnityObjectToClipPos(v.vertex);
                o.uv = v.texcoord;
                return o;
            }

            float4 fetchAt(sampler2D tex, float2 coord)
            {
                float2 uv = (clamp(coord, float2(0.0, 0.0), _AtlasSize.xy - float2(1.0, 1.0)) + float2(0.5, 0.5)) / _AtlasSize.xy;
                return tex2D(tex, uv);
            }

            float4 frag(v2f i) : SV_Target
            {
                float2 tc = floor(i.uv * _AtlasSize.xy);
                float sliceW = _BrickStride * _BrickStride;
                float2 brickOrigin = float2(floor(tc.x / sliceW) * sliceW, floor(tc.y / _BrickStride) * _BrickStride);
                float lx = tc.x - brickOrigin.x;
                float py = floor(lx / _BrickStride);
                float px = lx - py * _BrickStride;
                float pz = tc.y - brickOrigin.y;
                float3 p = float3(px, py, pz);

                float4 selfSh = fetchAt(_SrcSh, tc);
                float4 selfGeom = fetchAt(_GeomOpacity, tc);
                float selfPass = saturate(1.0 - selfGeom.r * (1.0 - selfGeom.g));
                float4 outSh = selfSh;

                float3 dirs[6];
                dirs[0] = float3(1.0, 0.0, 0.0);
                dirs[1] = float3(-1.0, 0.0, 0.0);
                dirs[2] = float3(0.0, 1.0, 0.0);
                dirs[3] = float3(0.0, -1.0, 0.0);
                dirs[4] = float3(0.0, 0.0, 1.0);
                dirs[5] = float3(0.0, 0.0, -1.0);

                for (int d = 0; d < 6; d++)
                {
                    float3 df = dirs[d];
                    float3 np = p - df;
                    if (np.x < 0.0 || np.x >= _BrickStride || np.y < 0.0 || np.y >= _BrickStride || np.z < 0.0 || np.z >= _BrickStride)
                    {
                        continue;
                    }
                    float2 nc = float2(brickOrigin.x + np.y * _BrickStride + np.x, brickOrigin.y + np.z);
                    float4 nSh = fetchAt(_SrcSh, nc);
                    float flux = max(nSh.x * 0.28209479 + dot(nSh.yzw, df) * 0.48860251, 0.0);
                    if (selfPass <= 0.01)
                    {
                        continue;
                    }
                    float e = flux * 0.25 * selfPass;
                    outSh += float4(e * 0.28209479, df * (e * 0.48860251));
                    float4 wallGeom = fetchAt(_GeomOpacity, nc);
                    float wallPass = saturate(1.0 - wallGeom.r * (1.0 - wallGeom.g));
                    if (wallPass <= 0.01)
                    {
                        float outFlux = max(selfSh.x * 0.28209479 + dot(selfSh.yzw, -df) * 0.48860251, 0.0);
                        float3 wallAlb = fetchAt(_GeomAlbedo, nc).rgb;
                        float chAlb = _ChannelSelector < 0.5 ? wallAlb.r : (_ChannelSelector < 1.5 ? wallAlb.g : wallAlb.b);
                        float be = outFlux * chAlb * 0.65 * 0.25;
                        outSh += float4(be * 0.28209479, df * (be * 0.48860251));
                    }
                }
                return outSh;
            }
            ENDCG
        }
    }
}
