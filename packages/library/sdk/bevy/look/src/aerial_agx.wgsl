// Canonical Ashfox physical sky background + profile-driven height-dependent aerial fog
// + single AgX display transform. Concatenated with `agx.wgsl` and `atmosphere.wgsl`.

struct AshfoxView {
    clip_from_world: mat4x4<f32>,
    unjittered_clip_from_world: mat4x4<f32>,
    world_from_clip: mat4x4<f32>,
    world_from_view: mat4x4<f32>,
    view_from_world: mat4x4<f32>,
    clip_from_view: mat4x4<f32>,
    view_from_clip: mat4x4<f32>,
    world_position: vec3<f32>,
    exposure: f32,
}

// Elevations of the sky table, `SKY_TABLE_ROWS` in `atmosphere.rs`.
const ASHFOX_SKY_ROWS: u32 = 64u;

struct AshfoxAerialAgxSettings {
    // xyz = fog linear RGB, w = enabled (1.0 or 0.0)
    fog_color: vec4<f32>,
    // x = density (m^-1), y = height_falloff (m^-1), z = mist_altitude (m), w = mist_density (m^-1)
    fog_params: vec4<f32>,
    // x = ref_y (m), y = clear_air_m, z = exposure_mul (1.0), w = has_depth (1.0 or 0.0)
    view_params: vec4<f32>,
    planet: array<vec4<f32>, 4>,
    // xyz = sun direction toward sky, w = mie_halo
    sky_sun_dir: vec4<f32>,
    // xyz = sun linear color (sky-scaled), w = alpenglow
    sky_sun_color: vec4<f32>,
    direct_normal: vec4<f32>,
    // xyz = zenith tint linear, w = rain_haze
    sky_zenith: vec4<f32>,
    // xyz = cosine-weighted mean radiance, w = cloud_coverage
    sky_mean: vec4<f32>,
    // xyz = haze linear, w = cloud_density
    sky_haze: vec4<f32>,
    // xyz = ground bounce linear, w = cloud_contrast
    sky_ground: vec4<f32>,
    // x = cloud_altitude (m), y = sky_enabled (1.0 or 0.0), z = daylight, w = reserved
    sky_extra: vec4<f32>,
    // x = saturation, y = shadow_fade, z = highlight_fade, w = contrast
    grade_params: vec4<f32>,
    // The sky table: three terms for each elevation, then the sun disc.
    sky_table: array<vec4<f32>, ASHFOX_SKY_ROWS * 3u + 1u>,
    water_extinction: vec4<f32>,
}

fn ashfoxPlanet(row: i32) -> vec4<f32> {
    return settings.planet[row];
}

struct FullscreenVertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@if(ASHFOX_TRANSPARENT)
@group(3) @binding(101) var<uniform> settings: AshfoxAerialAgxSettings;
@else
@group(0) @binding(0) var<uniform> settings: AshfoxAerialAgxSettings;
@if(!ASHFOX_TRANSPARENT)
@group(0) @binding(2) var<uniform> view: AshfoxView;
@if(!ASHFOX_TRANSPARENT && MULTISAMPLED)
@group(0) @binding(1) var depth_texture: texture_depth_multisampled_2d;
@if(!ASHFOX_TRANSPARENT && !MULTISAMPLED)
@group(0) @binding(1) var depth_texture: texture_depth_2d;
@if(!ASHFOX_TRANSPARENT && !AIR) @group(1) @binding(0) var screen_texture: texture_2d<f32>;
@if(!ASHFOX_TRANSPARENT) @group(1) @binding(0) var sky_sampler: sampler;
@if(!ASHFOX_TRANSPARENT) @group(1) @binding(1) var sky_map: texture_2d_array<f32>;

struct SkyMoment {
    sun_slice: vec4<f32>,
    direct_normal: vec4<f32>,
    disc_terms: vec4<f32>,
    zenith: vec4<f32>,
    haze_unit: vec4<f32>,
}
@if(!ASHFOX_TRANSPARENT) @group(1) @binding(2) var<uniform> moment: SkyMoment;

// @ashfox:generated-start aerial
// Generated from packages/library/sdk/shader-core/aerial.core.glsl (wgsl); do not edit.
// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
fn ashfoxAerialSubMix(skyAccess: f32, cameraSubterranean: f32) -> f32 {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

fn ashfoxAerialSubShadow(scatter: vec3<f32>, subMix: f32) -> vec3<f32> {
  return mix(scatter, vec3<f32>(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
fn ashfoxHeightFogOpticalDepth(dist: f32, camY: f32, worldY: f32, refY: f32, density: f32, heightFalloff: f32) -> f32 {
  var d: f32 = max(dist, 0.0);
  var rho: f32 = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) { return 0.0; }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  var lo: f32 = min(camY, worldY) - refY;
  var hi: f32 = max(camY, worldY) - refY;
  if (hi <= 0.0) { return rho * d; }
  var k: f32 = max(heightFalloff, 0.0);
  var below: f32 = select(0.0, -lo / (hi - lo), lo < 0.0);
  var h0: f32 = max(lo, 0.0);
  var x: f32 = k * (hi - h0);
  var hTerm: f32 = select(1.0 - 0.5 * x + x * x * 0.1666667, (1.0 - exp(-x)) / x, x > 0.001);
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Share of a sight line past the clear air. It starts at zero.
fn ashfoxAerialOnset(clearAirM: f32, dist: f32) -> f32 {
  return select(0.0, 1.0 - clearAirM / dist, dist > clearAirM);
}

// Opacity of height fog and valley mist beyond the clear air, in metres. The onset
// scales the optical depth, so the veil leaves zero without a kink.
fn ashfoxAerialVeil(clearAirM: f32, dist: f32, camY: f32, worldY: f32, refY: f32, density: f32, heightFalloff: f32, mistAltitude: f32, mistDensity: f32) -> f32 {
  var onset: f32 = ashfoxAerialOnset(clearAirM, dist);
  if (onset <= 0.0) { return 0.0; }
  var y0: f32 = mix(worldY, camY, onset);
  var segDist: f32 = dist - clearAirM;
  var od: f32 = ashfoxHeightFogOpticalDepth(segDist, y0, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(segDist, y0, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
  return min(1.0 - exp(-od * onset), 0.96);
}

fn ashfoxEvalAerialFog(clearAirM: f32, dist: f32, camY: f32, worldY: f32, refY: f32, density: f32, heightFalloff: f32, mistAltitude: f32, mistDensity: f32, skyScatter: vec3<f32>, skyAccess: f32, cameraSubterranean: f32) -> vec4<f32> {
  var fogAlpha: f32 = ashfoxAerialVeil(clearAirM, dist, camY, worldY, refY, density, heightFalloff, mistAltitude, mistDensity);
  if (fogAlpha <= 0.0) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  var subMix: f32 = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  var inscatter: vec3<f32> = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4<f32>(inscatter, fogAlpha);
}

// Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three.js).
fn ashfoxEvalNativeAerial(clearAirM: f32, camPos: vec3<f32>, worldPos: vec3<f32>, refY: f32, density: f32, heightFalloff: f32, valleyMist: vec2<f32>, horizonBase: vec3<f32>, horizonRayleigh: vec3<f32>, horizonMie: vec3<f32>, upperRayleigh: vec3<f32>, sunDir: vec3<f32>, skyAccess: f32, cameraSubterranean: f32) -> vec4<f32> {
  var ray: vec3<f32> = worldPos - camPos;
  var dist: f32 = length(ray);
  var dir: vec3<f32> = ray / max(dist, 0.0001);
  var sunLen: f32 = length(sunDir);
  var sDir: vec3<f32> = select(vec3<f32>(0.0, 1.0, 0.0), sunDir / sunLen, sunLen > 0.0001);
  var cosTheta: f32 = clamp(dot(dir, sDir), -1.0, 1.0);
  var dm: f32 = max(clamp(dir.y, 0.001, 1.0) - 0.001, 0.0);
  var phaseR: f32 = 0.0596831 * (1.0 + cosTheta * cosTheta);
  // Cornette-Shanks Mie phase with anisotropy g derived from the physical Mie-to-total scattering ratio.
  var mieRatio: f32 = length(horizonMie) / max(length(horizonRayleigh) + length(horizonMie), 0.0001);
  var g: f32 = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  var g2: f32 = g * g;
  var phaseM: f32 = 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  var rVec: vec3<f32> = mix(horizonRayleigh, upperRayleigh, clamp(dm / 0.139, 0.0, 1.0));
  var mVec: vec3<f32> = horizonMie / (1.0 + dm * 38.0);
  var scatter: vec3<f32> = max(horizonBase + rVec * phaseR + mVec * phaseM, vec3<f32>(0.0, 0.0, 0.0));
  return ashfoxEvalAerialFog(clearAirM, dist, camPos.y, worldPos.y, refY, density, heightFalloff, valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean);
}
// @ashfox:generated-end aerial

fn ashfox_ray_dir_from_uv(uv: vec2<f32>) -> vec3<f32> {
    let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
    let world_h = view.world_from_clip * ndc;
    if abs(world_h.w) <= 1e-6 {
        return vec3<f32>(0.0, 0.0, -1.0);
    }
    return normalize(world_h.xyz / world_h.w - view.world_position);
}

// The physical sky from the table, whose elevations are even in the square root of the view cosine.
fn ashfox_sky_scatter(dir: vec3<f32>) -> vec3<f32> {
    let at = sqrt(clamp((dir.y - 0.001) / 0.999, 0.0, 1.0)) * f32(ASHFOX_SKY_ROWS - 1u);
    let low = min(u32(at), ASHFOX_SKY_ROWS - 2u);
    let f = at - f32(low);
    var terms: mat3x3<f32>;
    for (var t = 0u; t < 3u; t += 1u) {
        let texel = low * 3u + t;
        terms[t] = mix(settings.sky_table[texel].xyz, settings.sky_table[texel + 3u].xyz, f);
    }
    return ashfoxSkyFromTerms(
        dir,
        settings.sky_sun_dir.xyz,
        settings.sky_sun_color.xyz,
        settings.sky_sun_color.w,
        terms,
    );
}

struct SkyTile {
    origin_unit: vec4<f32>,
    rows: vec4<u32>,
}
@if(SKY_BAKE) @group(0) @binding(3) var sky_output: texture_storage_2d_array<rgba16float, write>;
@if(SKY_BAKE) @group(0) @binding(4) var<uniform> tile: SkyTile;

@if(SKY_BAKE)
@compute @workgroup_size(8, 8, 1)
fn bake_sky(@builtin(global_invocation_id) id: vec3<u32>) {
    let xy = id.xy + vec2<u32>(0u, tile.rows.x);
    if xy.x >= textureDimensions(sky_output).x || xy.y >= tile.rows.y { return; }
    let dir = ashfoxSkyDirection(vec2<f32>(xy) + 0.5);
    let scatter = ashfox_sky_scatter(dir);
    let storm = clamp(settings.sky_zenith.w, 0.0, 1.0);
    let layer = ashfoxCloudLayerState(settings.sky_mean.w, settings.sky_haze.w, settings.sky_ground.w, storm);
    let cloud = ashfoxEvalCloudTransport(
        48,
        4,
        tile.origin_unit.xyz,
        dir,
        normalize(settings.sky_sun_dir.xyz),
        settings.direct_normal.xyz,
        settings.sky_mean.xyz,
        scatter,
        layer.x,
        layer.y,
        layer.z,
        settings.sky_extra.x,
        settings.sky_extra.w,
        ASHFOX_CLOUD_WIND_DIR,
        ASHFOX_CLOUD_WIND_SPEED,
        settings.sky_sun_dir.w,
        settings.fog_params.x,
        settings.fog_params.y,
        settings.view_params.x,
        3,
    );
    let below = mix(settings.sky_haze.xyz, settings.sky_ground.xyz, 0.45);
    let background = mix(below, scatter, smoothstep(-0.04, 0.0, dir.y));
    let value = vec4<f32>((background * (1.0 - cloud.a) + cloud.rgb) / tile.origin_unit.w, 1.0 - cloud.a);
    textureStore(sky_output, xy, tile.rows.z, value);
}

// Indirect specular excludes the solar disc, which the native directional BRDF owns.
@if(!ASHFOX_TRANSPARENT)
fn sky_radiance(dir: vec3<f32>) -> vec3<f32> {
    let uv = ashfoxSkyUv(dir);
    let layer = i32(moment.sun_slice.w);
    let t = fract(moment.sun_slice.w);
    var sky = textureSampleLevel(sky_map, sky_sampler, uv, layer, 0.0);
    if t > 0.0 {
        sky = mix(sky, textureSampleLevel(sky_map, sky_sampler, uv, (layer + 1) % 3, 0.0), t);
    }
    let sun_dir = moment.sun_slice.xyz;
    let haze = moment.haze_unit.xyz;
    let h = dir.y;
    let storm = clamp(moment.zenith.w, 0.0, 1.0);
    let day_haze = smoothstep(-0.12, 0.06, sun_dir.y);
    var celestial = ashfoxStars(dir, sun_dir, moment.zenith.xyz);
    @if(AIR) {
        celestial += ashfoxEvalSunDisc(dir, sun_dir, moment.direct_normal.xyz, moment.disc_terms);
    }
    var col = sky.rgb * moment.haze_unit.w + celestial * sky.a;
    if storm > 0.001 {
        let haze_luma = dot(haze, vec3<f32>(0.2126, 0.7152, 0.0722));
        var mist_col = mix(haze, vec3<f32>(haze_luma), 0.78 + 0.22 * storm) * mix(1.0, mix(0.68, 0.36, storm), day_haze);
        let band = exp(-max(h, 0.0) * mix(5.6, 3.8, storm));
        col = mix(col, mist_col, clamp(storm * 0.62 * band, 0.0, 0.72));
    }
    return max(col, vec3<f32>(0.0));
}

@if(SHOCKS)
struct ShockWaves {
    rows: array<vec4<f32>, 8>,
}
@if(SHOCKS)
@group(2) @binding(0) var<uniform> waves: ShockWaves;

// Reverse-Z. Use the closest covered sample, including at MSAA silhouettes.
@if(SHOCKS)
fn shock_depth(px: vec2<i32>) -> f32 {
    var depth = textureLoad(depth_texture, px, 0);
    @if(MULTISAMPLED)
    for (var i = 1u; i < textureNumSamples(depth_texture); i++) {
        depth = max(depth, textureLoad(depth_texture, px, i32(i)));
    }
    return depth;
}

@if(SHOCKS)
fn shock_pixel(px: vec2<i32>, uv: vec2<f32>) -> vec2<i32> {
    let size = vec2<i32>(textureDimensions(screen_texture));
    let ray = ashfox_ray_dir_from_uv(uv);
    for (var i = 0u; i < 8u; i += 2u) {
        let ring = waves.rows[i];
        if ring.w <= 0.0 { break; }
        let plane = waves.rows[i + 1u];
        let denom = dot(ray, plane.xyz);
        if abs(denom) < 1e-5 { continue; }
        let offset = dot(ring.xyz - view.world_position, plane.xyz);
        let t = offset / denom;
        if t <= 0.0 { continue; }
        let radial = view.world_position + t * ray - ring.xyz;
        let band = 1.0 - smoothstep(0.0, 0.22, abs(length(radial) / ring.w - 0.85));
        if band <= 0.0 { continue; }
        let depth = shock_depth(px);
        if depth <= 0.0 { return px; }
        let surface = view.world_from_clip * vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
        let distance = length(surface.xyz / surface.w - view.world_position);
        if distance + 0.002 < t { continue; }
        let dir = (view.view_from_world * vec4<f32>(radial, 0.0)).xy * vec2<f32>(1.0, -1.0);
        let tap = clamp(px + vec2<i32>(round(dir / max(length(dir), 1e-5) * plane.w * band)), vec2<i32>(0), size - 1);
        let tap_uv = (vec2<f32>(tap) + 0.5) / vec2<f32>(size);
        let tap_depth = shock_depth(tap);
        if tap_depth <= 0.0 { continue; }
        let source = view.world_from_clip * vec4<f32>(tap_uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), tap_depth, 1.0);
        let delta = source.xyz / source.w - ring.xyz;
        if dot(delta, plane.xyz) * sign(offset) >= -0.002 { return tap; }
    }
    return px;
}

// Blend 1-T against the attachment with the camera's scatter as the
// constant factor. No scene color read or second full-size image.
@if(!ASHFOX_TRANSPARENT)
@fragment
fn water_path(in: FullscreenVertexOutput, @if(MULTISAMPLED) @builtin(sample_index) sample: u32) -> @location(0) vec4<f32> {
    @if(!MULTISAMPLED) let sample = 0u;
    let depth = textureLoad(depth_texture, vec2<i32>(in.position.xy), i32(sample));
    if depth <= 0.0 { return vec4<f32>(1.0); }
    let h = view.world_from_clip * vec4<f32>(in.uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
    let tr = exp(-settings.water_extinction.rgb * distance(h.xyz / h.w, view.world_position));
    return vec4<f32>(1.0 - tr, 0.0);
}

fn fog_coverage(pos: vec3<f32>) -> f32 {
    if settings.fog_color.w <= 0.5 || settings.water_extinction.w != 0.0 { return 0.0; }
    return ashfoxAerialVeil(
        settings.view_params.y, distance(pos, view.world_position), view.world_position.y, pos.y,
        settings.view_params.x, settings.fog_params.x, settings.fog_params.y,
        settings.fog_params.z, settings.fog_params.w,
    );
}

fn fog_radiance(dir: vec3<f32>) -> vec3<f32> {
    if settings.sky_extra.y <= 0.5 { return settings.fog_color.rgb * view.exposure; }
    let horizon = normalize(vec3<f32>(dir.x, max(dir.y, 0.02), dir.z));
    let sky = ashfox_sky_scatter(horizon);
    let storm = clamp(settings.sky_zenith.w, 0.0, 1.0);
    if storm <= 0.001 { return sky * view.exposure; }
    let luma = dot(sky, vec3<f32>(0.2126, 0.7152, 0.0722));
    return mix(sky, vec3<f32>(luma), storm * 0.78) * view.exposure;
}

// Straight radiance takes the full veil. Premultiplied radiance takes its
// covered fraction and additive light receives transmittance alone.
@if(ASHFOX_TRANSPARENT)
fn ashfox_air(color: vec4<f32>, pos: vec3<f32>, coverage: f32) -> vec4<f32> {
    let veil = fog_coverage(pos);
    if veil <= 0.0 { return color; }
    var scatter = vec3<f32>(0.0);
    if coverage > 0.0 { scatter = fog_radiance(normalize(pos - view.world_position)) * coverage; }
    return vec4<f32>(mix(color.rgb, scatter, veil), color.a);
}

@if(AIR)
@fragment
fn air_path(in: FullscreenVertexOutput, @if(MULTISAMPLED) @builtin(sample_index) sample: u32) -> @location(0) vec4<f32> {
    @if(!MULTISAMPLED) let sample = 0u;
    let depth = textureLoad(depth_texture, vec2<i32>(in.position.xy), i32(sample));
    if depth <= 0.0 {
        if settings.sky_extra.y <= 0.5 { discard; }
        let dir = ashfox_ray_dir_from_uv(in.uv);
        return vec4<f32>(sky_radiance(normalize(dir)) * view.exposure, 1.0);
    }
    let h = view.world_from_clip * vec4<f32>(in.uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), depth, 1.0);
    if abs(h.w) <= 1e-6 { discard; }
    let pos = h.xyz / h.w;
    let coverage = fog_coverage(pos);
    if coverage <= 0.0 { discard; }
    return vec4<f32>(fog_radiance(normalize(pos - view.world_position)), coverage);
}

@if(!AIR && !ASHFOX_TRANSPARENT)
@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    @if(SHOCKS)
    let hdr = textureLoad(screen_texture, shock_pixel(vec2<i32>(in.position.xy), in.uv), 0);
    @else
    let hdr = textureLoad(screen_texture, vec2<i32>(in.position.xy), 0);
    let lit = max(hdr.rgb, vec3<f32>(0.0));
    // Bevy PBR already applies `view.exposure`; sky and fog scatter are already in the same linear scale.
    let out_lin = ashfox_agx_linear(lit, settings.view_params.z);
    let graded = clamp(
        ashfoxFilmGrade(
            out_lin,
            settings.grade_params.x,
            settings.grade_params.y,
            settings.grade_params.z,
            settings.grade_params.w,
        ),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );
    return vec4<f32>(graded, hdr.a);
}

@if(SKY_PROBE)
@group(0) @binding(3) var sky_probe: texture_storage_2d_array<rgba16float, write>;

// Bevy samples the cubemap in a left-handed frame.
fn probe_direction(face: u32, uv: vec2<f32>) -> vec3<f32> {
    let xy = uv * 2.0 - 1.0;
    let x = xy.x;
    let y = xy.y;
    let faces = array<vec3<f32>, 6>(
        vec3<f32>(1.0, -y, x), vec3<f32>(-1.0, -y, -x),
        vec3<f32>(x, 1.0, -y), vec3<f32>(x, -1.0, y),
        vec3<f32>(x, -y, -1.0), vec3<f32>(-x, -y, 1.0));
    return normalize(faces[face]);
}

// Preserve the face-local box filter of the roughness levels, in linear radiance.
@if(SKY_PROBE)
@compute @workgroup_size(8, 8, 1)
fn specular_sky(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(sky_probe);
    if any(id.xy >= size) { return; }
    let stride = 64u / size.x;
    var sum = vec3<f32>(0.0);
    for (var y = 0u; y < stride; y++) {
        for (var x = 0u; x < stride; x++) {
            let uv = (vec2<f32>(id.xy * stride + vec2<u32>(x, y)) + 0.5) / 64.0;
            sum += sky_radiance(probe_direction(id.z, uv));
        }
    }
    let color = sum / (f32(stride * stride) * moment.haze_unit.w);
    textureStore(sky_probe, id.xy, id.z, vec4<f32>(color, 1.0));
}

// Share 128 Fibonacci directions per group for normalized cosine convolution.
@if(SKY_PROBE) var<workgroup> directions: array<vec3<f32>, 128>;
@if(SKY_PROBE) var<workgroup> radiances: array<vec3<f32>, 128>;

@if(SKY_PROBE)
@compute @workgroup_size(8, 8, 1)
fn diffuse_sky(@builtin(global_invocation_id) id: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
    for (var i = lane; i < 128u; i += 64u) {
        let y = 1.0 - (f32(i) + 0.5) / 64.0;
        let r = sqrt(1.0 - y * y);
        let phi = 2.39996323 * f32(i);
        let dir = vec3<f32>(r * cos(phi), y, r * sin(phi));
        directions[i] = dir;
        radiances[i] = sky_radiance(dir);
    }
    workgroupBarrier();
    let size = textureDimensions(sky_probe);
    if any(id.xy >= size) { return; }
    let normal = probe_direction(id.z, (vec2<f32>(id.xy) + 0.5) / vec2<f32>(size));
    var sum = vec4<f32>(0.0);
    for (var i = 0u; i < 128u; i++) {
        sum += max(dot(normal, directions[i]), 0.0) * vec4<f32>(radiances[i], 1.0);
    }
    textureStore(sky_probe, id.xy, id.z, vec4<f32>(sum.rgb / (sum.w * moment.haze_unit.w), 1.0));
}
