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
      #pragma vertex vert
      #pragma fragment frag
      #pragma multi_compile_instancing
      #include "UnityCG.cginc"
      sampler2D _MainTex;
      sampler2D _AshfoxBatTex;
      CBUFFER_START(UnityPerMaterial)
        float4 _MainTex_ST;
        float4 _Color;
        float _Cutoff;
        float4 _AshfoxBatTex_TexelSize;
      CBUFFER_END
      float _AshfoxBatTime; float4 _AshfoxBatNormScale = float4(1,1,1,0);
      UNITY_INSTANCING_BUFFER_START(Props)
        UNITY_DEFINE_INSTANCED_PROP(float4, _AshfoxBatClip)
        UNITY_DEFINE_INSTANCED_PROP(float4, _AshfoxBatState)
      UNITY_INSTANCING_BUFFER_END(Props)
      struct appdata { float4 vertex : POSITION; float3 normal : NORMAL; float2 uv : TEXCOORD0; uint4 joints : BLENDINDICES; float4 weights : BLENDWEIGHT; UNITY_VERTEX_INPUT_INSTANCE_ID };
      struct v2f { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; float3 normal : TEXCOORD1; };
      float4 SampleBat(int bone, int off, int row) { return tex2Dlod(_AshfoxBatTex, float4((bone * 3 + off + 0.5) * _AshfoxBatTex_TexelSize.x, (row + 0.5) * _AshfoxBatTex_TexelSize.y, 0, 0)); }
      void AccumBone(int bone, float w, int r0, int r1, float f, float4 p4, float3 n3, inout float3 ap, inout float3 an) {
        if (w <= 0.0) return;
        float4 c0 = lerp(SampleBat(bone, 0, r0), SampleBat(bone, 0, r1), f);
        float4 c1 = lerp(SampleBat(bone, 1, r0), SampleBat(bone, 1, r1), f);
        float4 c2 = lerp(SampleBat(bone, 2, r0), SampleBat(bone, 2, r1), f);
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
        o.pos = UnityObjectToClipPos(float4(lp, 1.0)); o.uv = v.uv; o.normal = UnityObjectToWorldNormal(ln); return o;
      }
      fixed4 frag(v2f i) : SV_Target { fixed4 col = tex2D(_MainTex, i.uv) * _Color; clip(col.a - _Cutoff); col.rgb *= (0.45 + 0.55 * saturate(i.normal.y * 0.5 + 0.5)); return col; }
      ENDCG
    }
  }
}
