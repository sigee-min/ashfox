Shader "Hidden/Ashfox/PointDepth"
{
    SubShader
    {
        Pass
        {
            Cull Off ZWrite Off ZTest Always
            Blend One One
            BlendOp Min
            HLSLPROGRAM
            #pragma vertex vert
            #pragma fragment frag
            #include "UnityCG.cginc"
            // @ashfox:point-projection-start
            float4 _AshfoxOrigin;
            float _AshfoxFace, _AshfoxNear;
            float4 AshfoxProjectFace(float3 d)
            {
                int axis = (int)_AshfoxFace / 2;
                float t = d[axis] * (1 - 2 * ((int)_AshfoxFace & 1));
                float4 pos = float4(d[(axis + 1) % 3], d[(axis + 2) % 3], t - _AshfoxNear, t);
                #if UNITY_UV_STARTS_AT_TOP
                    pos.y = -pos.y;
                #endif
                return pos;
            }
            float3 AshfoxDelta(float3 worldPos)
            {
                return worldPos * float3(-1,1,1) - _AshfoxOrigin.xyz;
            }
            float AshfoxDepth(float3 delta) { return saturate(length(delta) / _AshfoxOrigin.w); }
            // @ashfox:point-projection-end
            struct Output { float4 pos : SV_POSITION; float3 delta : TEXCOORD0; };
            Output vert(float4 vertex : POSITION)
            {
                Output o;
                o.delta = AshfoxDelta(mul(unity_ObjectToWorld, vertex).xyz);
                o.pos = AshfoxProjectFace(o.delta);
                return o;
            }
            float frag(Output i) : SV_Target { return AshfoxDepth(i.delta); }
            ENDHLSL
        }
    }
}
