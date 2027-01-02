// Mean level, vertical displacement, coverage and derivative along the wave axis.
fn ashfox_water_surface_at(xz: vec2<f32>, mean: f32, coverage: f32, wave: vec2<f32>, seconds: f32) -> vec4<f32> {
    if wave.x <= 0.0 || coverage <= 0.0 { return vec4<f32>(mean, 0., coverage, 0.); }
    let k = 6.2831853 / wave.x;
    let phase = k * dot(xz, vec2<f32>(0.860129, 0.510077)) - sqrt(9.81 * k) * seconds;
    return vec4<f32>(mean, wave.y * sin(phase), coverage, wave.y * k * cos(phase));
}
