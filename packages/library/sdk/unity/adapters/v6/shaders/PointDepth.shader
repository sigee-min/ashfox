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
            float4 _AshfoxOrigin;
            float _AshfoxFace, _AshfoxNear;
            struct Output { float4 pos : SV_POSITION; float3 delta : TEXCOORD0; };
            Output vert(float4 vertex : POSITION)
            {
                Output o;
                float3 d = mul(unity_ObjectToWorld, vertex).xyz * float3(-1,1,1) - _AshfoxOrigin.xyz;
                o.delta = d;
                int axis = (int)_AshfoxFace / 2;
                float t = d[axis] * (1 - 2 * ((int)_AshfoxFace & 1));
                o.pos = float4(d[(axis + 1) % 3], d[(axis + 2) % 3], t - _AshfoxNear, t);
                #if UNITY_UV_STARTS_AT_TOP
                    o.pos.y = -o.pos.y;
                #endif
                return o;
            }
            float frag(Output i) : SV_Target { return saturate(length(i.delta) / _AshfoxOrigin.w); }
            ENDHLSL
        }
    }
}
