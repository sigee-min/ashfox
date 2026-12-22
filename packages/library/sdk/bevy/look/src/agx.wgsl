// Canonical Ashfox AgX display transform (shared with packages/library/sdk/shader-core/post.core.glsl).
//
// Contract:
// - Input / output primaries: linear Rec.709 / sRGB (D65 white point).
// - Middle gray: 0.18 linear maps to (log2(0.18) - (-12.47393)) / (4.026069 - (-12.47393)) = 0.606061.
// - Exposure units: linear multiplier `exposure_mul` applied once before inset.
// - Log interval: [-12.47393, 4.026069] EV (16.5 stops).
// - Contrast curve: Troy Sobotka 6th-order default AgX sigmoid polynomial (no Punchy look; optional luminance film grade follows AgX).
// - Output transfer: display-referred linear (`pow(max(c, 0.0), 2.2)`), encoded to sRGB OETF once at presentation.

const ASHFOX_AGX_MIN_EV: f32 = -12.47393;
const ASHFOX_AGX_MAX_EV: f32 = 4.026069;
const ASHFOX_AGX_EV_RANGE: f32 = 16.5;

fn ashfox_agx_inset(c: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        dot(vec3<f32>(0.842479062253094, 0.0784335999999992, 0.0792237451477643), c),
        dot(vec3<f32>(0.0423282422610123, 0.878468636469772, 0.0791661274605434), c),
        dot(vec3<f32>(0.0423756549057051, 0.0784336, 0.879142973793104), c),
    );
}

fn ashfox_agx_outset(c: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(
        dot(vec3<f32>(1.19687900512017, -0.0980208811401368, -0.0990297440797205), c),
        dot(vec3<f32>(-0.0528968517574562, 1.15190312990417, -0.0989611768448433), c),
        dot(vec3<f32>(-0.0529716355144438, -0.0980434501171241, 1.15107367264116), c),
    );
}

fn ashfox_agx_contrast(x: vec3<f32>) -> vec3<f32> {
    let x2 = x * x;
    let x4 = x2 * x2;
    return 15.5 * x4 * x2
        - 40.14 * x4 * x
        + 31.96 * x4
        - 6.868 * x2 * x
        + 0.4298 * x2
        + 0.1191 * x
        - 0.00232;
}

fn ashfox_agx_linear(color_linear: vec3<f32>, exposure_mul: f32) -> vec3<f32> {
    var c = max(color_linear * exposure_mul, vec3<f32>(0.0));
    c = ashfox_agx_inset(c);
    c = max(c, vec3<f32>(1e-10));
    c = log2(c);
    c = (c - vec3<f32>(ASHFOX_AGX_MIN_EV)) / ASHFOX_AGX_EV_RANGE;
    c = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
    c = ashfox_agx_contrast(c);
    c = ashfox_agx_outset(c);
    c = max(c, vec3<f32>(0.0));
    return clamp(pow(c, vec3<f32>(2.2)), vec3<f32>(0.0), vec3<f32>(1.0));
}

// @ashfox:generated-start filmGrade
// Generated from packages/library/sdk/shader-core/filmGrade.core.glsl (wgsl); do not edit.
// Luminance-dependent display-linear film grade (saturation, shadow fade, highlight fade).
fn ashfoxFilmGrade(colorLinear: vec3<f32>, saturation: f32, shadowFade: f32, highlightFade: f32) -> vec3<f32> {
  var c: vec3<f32> = max(colorLinear, vec3<f32>(0.0));
  var sat: f32 = clamp(saturation, 0.0, 2.0);
  var shFade: f32 = clamp(shadowFade, 0.0, 1.0);
  var hiFade: f32 = clamp(highlightFade, 0.0, 1.0);
  if (sat == 1.0 && shFade == 0.0 && hiFade == 0.0) {
    return c;
  }
  var lum: f32 = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  var shadowMask: f32 = 1.0 - smoothstep(0.015, 0.20, lum);
  var hiMask: f32 = smoothstep(0.50, 0.94, lum);
  sat *= mix(1.0, 1.0 - shFade * 0.85, shadowMask);
  sat *= mix(1.0, 1.0 - hiFade * 0.78, hiMask);
  return max(mix(vec3<f32>(lum), c, sat), vec3<f32>(0.0));
}
// @ashfox:generated-end filmGrade
