//! Bevy 0.20.1 `MaterialExtension` binding `water.wgsl` onto exported water meshes.
//!
//! Uses `ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>` with analytic multiscale
//! ripples (zero legacy normal-map texture), IOR-1.333 Fresnel (grazing limit 1.0), and
//! Beer-Lambert optical absorption driven by [`AshfoxLookPlan`].

use crate::materials::{
    DIELECTRIC_LIGHTING, WATER_IOR, WATER_SHADER_WGSL, bevy_reflectance_from_ior,
};
use crate::{AshfoxLookPlan, AshfoxWaterBody};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::material::AlphaMode;
use bevy::math::Vec3;
use bevy::pbr::{ExtendedMaterial, MaterialExtension, StandardMaterial};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::{Shader, ShaderRef};

/// Fixed internal handle for the Bevy `MaterialExtension` shader built from `water.wgsl`.
pub const WATER_EXT_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("8c1e74f2-5b0d-4a39-9e62-7d3c1a40f812");

/// Optical and motion values in the same order as the validated scene.
#[derive(Clone, Copy, Debug, Default, PartialEq, ShaderType)]
pub struct AshfoxWaterOptics {
    /// Linear material emission.
    pub emission: Vec3,
    /// Authored extinction rgb.
    pub extinction_rgb: Vec3,
    /// Authored roughness.
    pub roughness: f32,
    /// Authored shore extinction rgb.
    pub shore_extinction_rgb: Vec3,
    /// Authored ripple slope.
    pub ripple_slope: f32,
    /// Authored scatter albedo.
    pub scatter_albedo: Vec3,
    /// Authored flow speed mps.
    pub flow_speed_mps: f32,
    /// Authored foam color.
    pub foam_color: Vec3,
    /// Authored wave clock.
    pub wave_clock: f32,
    /// Authored min surface alpha.
    pub min_surface_alpha: f32,
    /// Authored toksvig dist meters.
    pub toksvig_dist_meters: f32,
    /// Authored toksvig roughness gain.
    pub toksvig_roughness_gain: f32,
    /// Authored refraction strength.
    pub refraction_strength: f32,
    /// Authored caustic strength.
    pub caustic_strength: f32,
    /// Authored foam style.
    pub foam_style: f32,
    /// Authored foam strength.
    pub foam_strength: f32,
    /// Authored foam band width m.
    pub foam_band_width_m: f32,
    /// Authored foam persistence s.
    pub foam_persistence_s: f32,
    /// Authored wave length m.
    pub wave_length_m: f32,
    /// Authored wave amplitude m.
    pub wave_amplitude_m: f32,
    /// Authored wave steepness.
    pub wave_steepness: f32,
    /// Authored clarity.
    pub clarity: f32,
    /// Authored god ray strength.
    pub god_ray_strength: f32,
}

impl From<&AshfoxWaterBody> for AshfoxWaterOptics {
    fn from(body: &AshfoxWaterBody) -> Self {
        Self {
            emission: Vec3::from_array(body.emission),
            extinction_rgb: Vec3::from_array(body.extinction_per_meter),
            roughness: body.ggx_roughness,
            shore_extinction_rgb: Vec3::from_array(body.shore_extinction_per_meter),
            ripple_slope: body.ripple_slope,
            scatter_albedo: Vec3::from_array(body.scatter_albedo),
            flow_speed_mps: body.flow_speed_mps,
            foam_color: Vec3::from_array(body.foam_color),
            wave_clock: body.wave_clock,
            min_surface_alpha: body.min_surface_alpha,
            toksvig_dist_meters: body.toksvig_dist_meters,
            toksvig_roughness_gain: body.toksvig_roughness_gain,
            refraction_strength: body.refraction_strength,
            caustic_strength: body.caustic_strength,
            foam_style: match body.foam_style.as_str() {
                "none" => 0.,
                "contact" => 1.,
                "surf" => 2.,
                "rapids" => 3.,
                _ => unreachable!(),
            },
            foam_strength: body.foam_strength,
            foam_band_width_m: body.foam_band_width_m,
            foam_persistence_s: body.foam_persistence_s,
            wave_length_m: body.wave_length_m,
            wave_amplitude_m: body.wave_amplitude_m,
            wave_steepness: body.wave_steepness,
            clarity: body.clarity,
            god_ray_strength: body.god_ray_strength,
        }
    }
}

/// The tile vertices address this table in scene order.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxWaterParams {
    /// Validated body optics in scene order.
    pub bodies: [AshfoxWaterOptics; 8],
    /// Material-selected slot for an individual surface.
    pub body_index: u32,
    /// Animation time in seconds.
    pub time: f32,
    /// Rain ripple phase in cycles.
    pub ripple_phase: f32,
    /// Rain ripple frequency in Hz.
    pub ripple_rate: f32,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Unit vector pointing toward the primary sun/moon.
    pub sun_dir: Vec3,
    /// Linear sun/moon color irradiance multiplier.
    pub sun_color: Vec3,
}

/// No optics of its own: they come from the authored body through `apply_body`.
impl Default for AshfoxWaterParams {
    fn default() -> Self {
        Self {
            bodies: Default::default(),
            body_index: 0,
            time: 0.,
            ripple_phase: 0.,
            ripple_rate: 0.,
            rain_intensity: 0.0,
            sun_dir: Vec3::new(0.45, 0.78, -0.42).normalize(),
            sun_color: Vec3::new(1.0, 0.96, 0.88),
        }
    }
}

impl AshfoxWaterParams {
    /// Takes the authored optics of the water body this material draws.
    pub fn apply_body(&mut self, body: &AshfoxWaterBody) {
        self.bodies[self.body_index as usize] = body.into();
    }

    /// Updates optical lighting fields from the active [`AshfoxLookPlan`] and runtime rain intensity.
    pub fn apply_plan(&mut self, plan: &AshfoxLookPlan, time_s: f32, rain_intensity: f32) {
        self.time = time_s;
        self.bodies =
            std::array::from_fn(|i| plan.water.get(i).map(Into::into).unwrap_or_default());
        let to_sun = (-plan.sun.light_forward.as_vec3()).normalize_or(Vec3::Y);
        self.sun_dir = to_sun;
        let [sr, sg, sb] = plan.sun.linear_rgb;
        // Direct illuminance in lux and sky luminance in cd/m² share the view exposure.
        let sun_lux = plan.sun.illuminance_lux.max(0.0);
        self.sun_color = Vec3::new(sr, sg, sb) * sun_lux;
        self.rain_intensity = rain_intensity.clamp(0.0, 1.0);
    }
}

/// Bevy 0.20.1 `MaterialExtension` carrying analytic Ashfox water uniforms.
#[derive(Asset, TypePath, AsBindGroup, Debug, Clone, Default)]
pub struct AshfoxWaterExtension {
    /// Analytic water parameters bound at `@group(3) @binding(100)`.
    #[uniform(100)]
    pub params: AshfoxWaterParams,
}

impl AshfoxWaterExtension {
    /// Binds water to Bevy's screen-space transmission: a surface that reads the opaque scene
    /// behind it and writes its pixel once, without a blend.
    pub fn material(mut base: StandardMaterial, params: AshfoxWaterParams) -> AshfoxWaterMaterial {
        base.metallic = 0.0;
        base.ior = WATER_IOR as f32;
        base.reflectance = bevy_reflectance_from_ior(WATER_IOR).unwrap_or(0.5);
        base.perceptual_roughness = params.bodies[params.body_index as usize].roughness;
        base.alpha_mode = AlphaMode::Opaque;
        // Above zero is what puts a material in Bevy's transmissive pass; the shader takes the
        // transmitted share from the extinction.
        base.specular_transmission = 1.0;
        AshfoxWaterMaterial {
            base,
            extension: Self { params },
        }
    }
}

impl MaterialExtension for AshfoxWaterExtension {
    fn vertex_shader() -> ShaderRef {
        WATER_EXT_SHADER_HANDLE.clone().into()
    }

    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(WATER_EXT_SHADER_HANDLE.clone())
    }
}

/// Water surface and cascade material for meshes with `ashfoxWater` data.
pub type AshfoxWaterMaterial = ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>;

const WATER_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex, FragmentOutput},
    mesh_functions,
    mesh_view_bindings::view,
    view_transformations::{position_world_to_clip, ndc_to_frag_coord, frag_coord_to_ndc, position_ndc_to_world},
};
@if(DEPTH_PREPASS)
import bevy_pbr::prepass::utils::prepass_depth;
@if(VIEW_TRANSMISSION_TEXTURE)
import bevy_pbr::render::mesh_view_bindings::view_transmission_texture;

"#;

const WATER_EXT_ENTRY: &str = r#"
@group(3) @binding(100)
var<uniform> water: AshfoxWaterParams;

struct WaterSurface {
    @builtin(position) pixel: vec4<f32>,
    @location(0) world: vec4<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) surface: vec2<f32>,
    @location(3) flow: vec2<f32>,
    @location(4) channels: vec4<f32>,
    @location(5) sky: vec4<f32>,
    @location(6) @interpolate(flat) slot: u32,
}

@vertex
fn vertex(input: Vertex) -> WaterSurface {
    let local = decompress_vertex(input, input.instance_index);
    let transform = mesh_functions::get_world_from_local(input.instance_index);
    var out: WaterSurface;
    out.world = mesh_functions::mesh_position_local_to_world(transform, vec4<f32>(local.position, 1.0));
    out.normal = mesh_functions::mesh_normal_local_to_world(local.normal, input.instance_index);
    out.sky = vec4<f32>(1.0, 1.0, 0.0, 0.0);
    out.slot = water.body_index;
    @if(VERTEX_UVS_B && VERTEX_COLORS) {
        let packed = u32(round(local.uv_b.y));
        out.slot = packed & 255u;
        let sky = (~vec2<u32>(packed) >> vec2<u32>(8u, 16u)) & vec2<u32>(255u);
        out.sky = vec4<f32>(vec2<f32>(sky) / 255.0, 0.0, 0.0);
        let angle = local.uv_b.x * 6.2831853;
        out.flow = select(vec2<f32>(0.0), vec2<f32>(cos(angle), sin(angle)), local.uv_b.x > 0.0);
        out.channels = local.color;
        let optics = water.bodies[out.slot];
        let depth = local.color.x / 64.0;
        let marine = local.uv.y;
        out.surface = local.uv;
        // Preserve the authored offshore chop, with vertical motion alone at banks.
        if optics.wave_length_m > 0.0 && out.normal.y > 0.95 && local.color.z == 0.0 {
            let k = 6.2831853 / optics.wave_length_m;
            let axis = vec2<f32>(0.860129, 0.510077);
            let wave = vec2<f32>(optics.wave_length_m, optics.wave_amplitude_m);
            let surface = ashfox_water_surface_at(out.world.xz, out.world.y, 1., wave, water.time * optics.wave_clock);
            let offshore = smoothstep(0., 1.2, local.uv.x);
            let scale = mix(1., marine * smoothstep(0., 1., depth), offshore);
            let chop = offshore * min(optics.wave_steepness, 0.95 / max(k * scale * wave.y, 0.001));
            let drift = axis * (chop * scale * surface.w / k);
            out.world += vec4<f32>(drift.x, scale * surface.y, drift.y, 0.0);
            let slope = axis * (scale * surface.w);
            out.normal = normalize(vec3<f32>(-slope.x, 1.0 - chop * k * scale * surface.y, -slope.y));
        }
    }
    out.pixel = position_world_to_clip(out.world.xyz);
    return out;
}

@if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE)
fn scene_pixel(p: vec3<f32>, mirror_bed: bool) -> vec3<f32> {
    let clip = position_world_to_clip(p);
    if clip.w <= 0.0 { return vec3<f32>(0.0); }
    let ndc = clip.xyz / clip.w;
    if (!mirror_bed && any(abs(ndc.xy) >= vec2<f32>(1.0))) || ndc.z <= 0.0 || ndc.z > 1.0 {
        return vec3<f32>(0.0);
    }
    // Only the underwater bed fallback mirrors its footprint. A ray outside
    // the viewport has no scene depth to intersect.
    let covered = select(ndc.xy, sign(ndc.xy) * (1.0 - abs(1.0 - abs(ndc.xy))), mirror_bed);
    let pixel = clamp(ndc_to_frag_coord(covered), vec2<f32>(0.5), view.viewport.zw - 0.5);
    return vec3<f32>(view.viewport.xy + pixel, ndc.z);
}

fn ashfoxWaterClip(point: vec3<f32>) -> vec4<f32> {
    return position_world_to_clip(point);
}

fn ashfoxWaterSide(clip: vec4<f32>) -> f32 {
    @if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE) {
        if clip.w > 0.0 && all(abs(clip.xy) < vec2<f32>(clip.w)) {
            let pixel = view.viewport.xy + ndc_to_frag_coord(clip.xy / clip.w);
            let depth = prepass_depth(vec4<f32>(pixel, 0.0, 1.0), 0u);
            return select(select(1.0, -1.0, clip.z > depth * clip.w), -2.0, depth <= 0.0);
        }
    }
    return 2.0;
}

fn ashfoxWaterSeen(clip: vec4<f32>) -> vec4<f32> {
    @if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE) {
        let ndc = clip.xyz / clip.w;
        let depth = max(prepass_depth(vec4<f32>(view.viewport.xy + ndc_to_frag_coord(ndc.xy), 0.0, 1.0), 0u), 1e-8);
        return vec4<f32>(position_ndc_to_world(vec3<f32>(ndc.xy, depth)), depth_ndc_to_view_z(depth) - depth_ndc_to_view_z(ndc.z));
    }
    return vec4<f32>(0.0);
}

// A cone in world space projected at the reflected hit. Keep every tap
// on the submerged side, including when the footprint touches the sky.
@if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE)
fn bed_reflection(pixel: vec2<f32>, depth: f32, height: f32, travel: f32, cone: f32) -> vec3<f32> {
    let radius = clamp(cone * travel * abs(view.clip_from_view[1].y) * view.viewport.w
        / max(-2.0 * depth_ndc_to_view_z(depth), 0.001), 0.5, 12.0);
    var sum = textureLoad(view_transmission_texture, vec2<i32>(pixel), 0).rgb;
    var weight = 1.0;
    for (var i = 0; i < 8; i++) {
        let angle = f32(i) * 2.399963;
        let xy = pixel + vec2<f32>(cos(angle), sin(angle)) * sqrt((f32(i) + 0.5) / 8.0) * radius;
        if any(xy < view.viewport.xy) || any(xy >= view.viewport.xy + view.viewport.zw) { continue; }
        let tap = vec4<f32>(xy, 0.0, 1.0);
        let z = prepass_depth(tap, 0u);
        if z > 0.0 && position_ndc_to_world(vec3<f32>(frag_coord_to_ndc(tap).xy, z)).y < height {
            sum += textureLoad(view_transmission_texture, vec2<i32>(xy), 0).rgb;
            weight += 1.0;
        }
    }
    return sum / weight;
}

@if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE)
struct SceneHit {
    color: vec3<f32>,
    travel: f32,
    confidence: f32,
}

@if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE)
fn clip_exit(c0: vec4<f32>, c1: vec4<f32>) -> f32 {
    let d0 = vec4<f32>(c0.w - c0.x, c0.w + c0.x, c0.w - c0.y, c0.w + c0.y);
    let d1 = vec4<f32>(c1.w - c1.x, c1.w + c1.x, c1.w - c1.y, c1.w + c1.y);
    let u = select(vec4<f32>(1.0), d0 / max(d0 - d1, vec4<f32>(1e-6)), d1 <= vec4<f32>(0.0));
    return min(min(u.x, u.y), min(u.z, u.w));
}

// Only the first front-to-back crossing can be visible. A silhouette jump
// larger than the refined interval is an occluder, not a reflection.
@if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE)
fn reflected_scene(p: vec3<f32>, r: vec3<f32>, footprint: f32, cone: f32) -> SceneHit {
    var near = 0.0;
    var far = max(0.12, 2.0 * footprint);
    for (var i = 0; i < 12; i++) {
        var pixel = scene_pixel(p + far * r, false);
        var exited = false;
        if pixel.z == 0.0 {
            let u = clip_exit(position_world_to_clip(p + near * r), position_world_to_clip(p + far * r));
            if u <= 0.0 || u >= 1.0 { break; }
            far = mix(near, far, u * 0.999);
            pixel = scene_pixel(p + far * r, false);
            if pixel.z == 0.0 { break; }
            exited = true;
        }
        let d = prepass_depth(vec4<f32>(pixel, 1.0), 0u);
        if d >= pixel.z {
            var hit = pixel;
            var depth = d;
            for (var j = 0; j < 5; j++) {
                let mid = 0.5 * (near + far);
                let probe = scene_pixel(p + mid * r, false);
                let z = prepass_depth(vec4<f32>(probe, 1.0), 0u);
                if probe.z > 0.0 && z >= probe.z {
                    far = mid;
                    hit = probe;
                    depth = z;
                } else { near = mid; }
            }
            let error = depth_ndc_to_view_z(depth) - depth_ndc_to_view_z(hit.z);
            if error > far - near + 0.05 || far < footprint { break; }
            let uv = (hit.xy - view.viewport.xy) / view.viewport.zw;
            let edge = smoothstep(vec2<f32>(0.0), vec2<f32>(0.08), min(uv, 1.0 - uv));
            let confidence = edge.x * edge.y;
            if cone > 0.0 {
                let point = position_ndc_to_world(vec3<f32>(frag_coord_to_ndc(vec4<f32>(hit, 1.0)).xy, depth));
                if point.y >= p.y { break; }
                return SceneHit(bed_reflection(hit.xy, depth, p.y, far, cone), far, confidence);
            }
            return SceneHit(textureLoad(view_transmission_texture, vec2<i32>(hit.xy), 0).rgb, far, confidence);
        }
        if exited { break; }
        near = far;
        far *= 1.82;
    }
    return SceneHit(vec3<f32>(0.0), 0.0, 0.0);
}

fn cell_edge(p: vec2<f32>, t: f32) -> f32 {
    var nearest = vec2<f32>(8.0);
    for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
            let cell = vec2<f32>(f32(x), f32(y));
            let seed = ashfox_water_hash21(floor(p) + cell);
            let delta = cell + 0.5 + 0.38 * sin(vec2<f32>(6.28, 39.1) * seed + t) - fract(p);
            let d = dot(delta, delta);
            nearest = vec2<f32>(min(nearest.x, d), min(nearest.y, max(nearest.x, d)));
        }
    }
    return 1.0 - smoothstep(0.0, 0.11, nearest.y - nearest.x);
}

fn water_noise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let u = smoothstep(vec2<f32>(0.0), vec2<f32>(1.0), fract(p));
    let a = ashfox_water_hash21(i);
    let b = ashfox_water_hash21(i + vec2<f32>(1.0, 0.0));
    let c = ashfox_water_hash21(i + vec2<f32>(0.0, 1.0));
    let d = ashfox_water_hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// A lane has a stable width and phase. Fade each octave before its
// projected width falls below two pixels, including on grazing faces.
fn water_lane(p: vec2<f32>, scale: f32, footprint: f32) -> f32 {
    let lane = floor(p.x * scale);
    let seed = ashfox_water_hash21(vec2<f32>(lane, scale));
    let phase = p.y * (0.65 + seed * 0.4) + seed * 17.0;
    let envelope = smoothstep(0.0, 0.16, fract(phase)) * (1.0 - smoothstep(0.45, 1.0, fract(phase)));
    let intensity = ashfox_water_hash21(vec2<f32>(lane, floor(phase)));
    return mix(0.09, envelope * smoothstep(0.52, 0.98, intensity), 1.0 - smoothstep(0.25, 0.7, footprint * scale));
}

fn water_churn(p: vec2<f32>, mask: f32, time: f32, footprint: f32) -> f32 {
    let grid = floor(p * 16.0) / 16.0;
    let froth = water_noise(grid * 3.5 + vec2<f32>(time * 0.7, -time));
    let bubbles = ashfox_water_hash21(grid);
    let patches = smoothstep(0.69, 1.05, mask + 0.65 * (froth - 0.5) + bubbles * 0.26);
    return mix(patches, smoothstep(0.32, 1.0, mask), smoothstep(0.035, 0.15, footprint));
}

@fragment
fn fragment(in: WaterSurface) -> FragmentOutput {
    var out: FragmentOutput;
    @if(!(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE))
    discard;
    @if(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE) {
        let p = in.world.xyz;
        let v = normalize(view.world_position - p);
        let optics = water.bodies[in.slot];
        let t = water.time * optics.wave_clock;
        let flow = in.flow * optics.flow_speed_mps;
        let footprint = max(length(dpdx(p.xz)), length(dpdy(p.xz)));
        let rip = ashfox_eval_world_ripple_normal(p.xz, flow, t, optics.ripple_slope, footprint);
        let rain = select(0.0, in.sky.y * water.rain_intensity, water.ripple_rate > 0.0);
        let drops = ashfox_water_smooth_grad(p.xz * 9.0 + vec2<f32>(water.ripple_phase)) * rain * 0.035;
        let base = normalize(in.normal);
        let sheet = in.channels.z > 0.5;
        let height = in.channels.x / 64.0;
        let drop = height * in.channels.w;
        let foot = height * in.channels.y;
        let travel = sqrt(1.0 + 2.0 * drop) - 1.0;
        let across = dot(p.xz, vec2<f32>(base.z, -base.x));
        let face_width = fwidth(across);
        let below = !sheet && v.y < 0.0;
        let face = select(-base, base, dot(base, v) >= 0.0);
        let slope = rip.xz + drops;
        let n = normalize(face + vec3<f32>(slope.x, 0.0, slope.y));
        let cos_view = clamp(dot(n, v), 0.0, 1.0);
        let rough = clamp(sqrt(optics.roughness * optics.roughness + rip.w)
            + smoothstep(0.0, max(0.001, optics.toksvig_dist_meters), distance(view.world_position, p)) * optics.toksvig_roughness_gain * rip.w, 0.045, 1.0);
        let light = surface_light(in.pixel, in.world, n, v, rough, ASHFOX_WATER_F0);
        // A vertical sheet collects sky light from both sides. Bubbles redirect
        // the open hemisphere over 4π, including where the face is in shadow.
        let beam = water.sun_color * (view.exposure / 3.14159265);
        let air = select(max(in.channels.w, in.channels.y), 1.0, sheet) * optics.foam_strength;
        let sky = (light.diffuse * view.exposure + beam * (0.25 * air * light.cloud)) * in.sky.x;
        let incidence = select(water.sun_dir.y, dot(face, water.sun_dir), sheet);
        let sun = beam * (light.sun_visibility * max(0.0, incidence));
        let r = reflect(-v, n);
        let env = light.sky * (view.exposure * in.sky.x);
        var reflection = env;
        if r.y > 0.0 && !below {
            let hit = reflected_scene(p, r, footprint, 0.0);
            reflection = mix(env, hit.color, hit.confidence);
        }

        let refr_n = normalize(mix(face, n, optics.refraction_strength));
        let incident = dot(v, refr_n);
        let critical = sqrt(1.0 - 1.0 / (ASHFOX_WATER_IOR * ASHFOX_WATER_IOR));
        let cone = 2.0 * sqrt(rough * rough * rough * rough + dot(slope, slope));
        let width = clamp(fwidth(incident) + footprint / max(distance(view.world_position, p), 0.001) + cone, 0.005, 0.08);
        let direction = refract(-v, refr_n, select(1.0 / ASHFOX_WATER_IOR, ASHFOX_WATER_IOR, below));
        let tir = dot(direction, direction) == 0.0;
        let d = prepass_depth(in.pixel, 0u);
        // The wall carries fall height, independent of the optical path across it.
        var vertical = select(height, min(1.6, height), sheet);
        var bed = vec3<f32>(0.0);
        var valid = false;
        // The eye ray can hit a bank wall. Two dry corners halve the rim
        // depth, so aim below it and reconstruct the actual bed from depth.
        let aim = scene_pixel(p - vec3<f32>(0., min(0.8, 2. * height), 0.), false);
        let tap = vec4<f32>(aim, 1.);
        let bed_raw = prepass_depth(tap, 0u);
        let bed_point = position_ndc_to_world(vec3<f32>(frag_coord_to_ndc(tap).xy, max(bed_raw, 1e-8)));
        let bed_face = cross(dpdx(bed_point), dpdy(bed_point));
        var foam_depth = -1.;
        if d > 0.0 && d < in.pixel.z {
            // A crossed blade is vertical, even when its tip breaks the surface.
            if !below && aim.z > 0. && bed_raw > 0. && abs(bed_face.y) > 0.9 * length(bed_face) {
                foam_depth = p.y - bed_point.y;
            }
            // A falling sheet is thin and does not shift what stands behind it.
            if sheet {
                bed = textureLoad(view_transmission_texture, vec2<i32>(in.pixel.xy), 0).rgb;
                valid = true;
            }
        }
        var bed_p = p;
        if !sheet && !tir && optics.min_surface_alpha < 1.0 {
            let pixel = -2.0 * depth_ndc_to_view_z(in.pixel.z) / (view.clip_from_view[1].y * view.viewport.w);
            let hit = ashfoxWaterTransmission(p, -v, direction, height, pixel);
            if hit.w > 0.0 {
                bed_p = hit.xyz;
                bed = textureLoad(view_transmission_texture, vec2<i32>(scene_pixel(bed_p, false).xy), 0).rgb;
                vertical = abs(p.y - bed_p.y);
                valid = true;
            }
        }
        let path = vertical / max(abs(select(direction.y, dot(direction, face), sheet)), 0.001);
        let sun_ray = refract(-water.sun_dir, vec3<f32>(0.0, 1.0, 0.0), 1.0 / ASHFOX_WATER_IOR);
        var color: vec3<f32>;
        let transparent = 1.0 - step(1.0, optics.min_surface_alpha);
        if below {
            let ray = ashfox_water_smooth_grad(p.xz + vec2<f32>(t * 0.08));
            let shafts = sun * optics.god_ray_strength * dot(ray, ray);
            // The main depth pass owns the camera segment.
            let ext = optics.extinction_rgb;
            let scatter = optics.scatter_albedo * (sun + sky);
            let bounce = reflected_scene(p, r, footprint, cone);
            let depth = in.channels.x / 64.0;
            var reflected = mix(scatter, bounce.color, exp(-ext * bounce.travel));
            if bounce.confidence < 0.999 {
                var fallback = scatter;
                if depth > 0.0 && r.y < 0.0 {
                    let travel = depth / -r.y;
                    // When no bottom texel is visible, use the body's diffuse
                    // albedo under the incident light reaching the packed depth.
                    var bottom = optics.scatter_albedo * (sky * exp(-ext * depth)
                        + sun * exp(-ext * (depth / max(abs(sun_ray.y), 0.001))));
                    let pixel = scene_pixel(p + travel * r, true);
                    if pixel.z > 0.0 {
                        let z = prepass_depth(vec4<f32>(pixel, 1.0), 0u);
                        if z > 0.0 && position_ndc_to_world(vec3<f32>(frag_coord_to_ndc(vec4<f32>(pixel, 1.0)).xy, z)).y < p.y {
                            bottom = bed_reflection(pixel.xy, z, p.y, travel, cone);
                        }
                    }
                    fallback = mix(scatter, bottom, exp(-ext * travel));
                }
                reflected = mix(fallback, reflected, bounce.confidence);
            }
            var transmitted = bed;
            @if(ENVIRONMENT_MAP) {
                if !tir && !valid {
                    let cluster = clusters::view_fragment_cluster_index(in.pixel.xy, depth_ndc_to_view_z(in.pixel.z), view.clip_from_view[3].w == 1.0);
                    var ranges = clusters::unpack_clusterable_object_index_ranges(cluster);
                    let layer = lighting::LayerLightingInput(n, direction, cos_view, rough, rough * rough);
                    transmitted = compute_radiances(layer, &ranges, p, false).radiance * (view.exposure * in.sky.x);
                }
            }
            let window = transparent * smoothstep(critical, critical + width, incident)
                * (1.0 - ashfox_water_fresnel(dot(direction, -refr_n)));
            color = mix(reflected, transmitted, window) + shafts;
        } else {
            let sun_path = vertical / max(abs(sun_ray.y), 0.001);
            let shore = select(vertical, in.channels.x / 64.0, in.channels.x > 0.0);
            let ext = mix(optics.shore_extinction_rgb, optics.extinction_rgb, smoothstep(0.35, 3.2, shore));
            let transmit = transparent * ashfox_water_transmittance(ext, path, sun_path);
            if valid && !sheet && optics.caustic_strength > 0.0 && water.sun_dir.y > 0.0 && footprint < 0.25 {
                let at = bed_p.xz - sun_ray.xz * sun_path;
                let focus = cell_edge(at * 1.7, t) * cell_edge(at * 3.4, -t * 1.4);
                bed *= 1.0 + focus * optics.caustic_strength * optics.clarity * light.sun_visibility * smoothstep(0.0, 0.06, vertical);
            }
            var body = ashfox_water_body(bed, optics.scatter_albedo, sun, sky, transmit);
            if !valid { body = optics.scatter_albedo * (sun + sky); }
            if sheet {
                let scatter = optics.foam_color * exp(-ext * vertical) * sky;
                body = mix(body, scatter, optics.foam_strength * 0.38);
            }
            color = mix(body, reflection, ashfox_water_fresnel(cos_view)) + light.glint * view.exposure;

            if optics.foam_style > 0.0 {
                var coverage: f32;
                if sheet {
                    let lane = vec2<f32>(across, travel - t * optics.flow_speed_mps * 2.8);
                    let ribbons = 0.21 * water_lane(lane, 2.0, face_width)
                        + 0.39 * water_lane(lane, 5.0, face_width)
                        + 0.66 * water_lane(lane, 12.0, face_width);
                    let rim = max(1.0 - smoothstep(0.0, 0.55, drop), 1.0 - smoothstep(0.0, 1.6, foot));
                    coverage = ribbons + rim * 0.32 + water_churn(vec2<f32>(across, drop), rim, t, face_width);
                } else {
                    let band = max(0.001, optics.foam_band_width_m);
                    let contact = (1. - smoothstep(0., band, in.surface.x)) * (1. - smoothstep(0.25, 0.8, foam_depth));
                    let surf = in.surface.y * smoothstep(0.0, band, optics.wave_amplitude_m) * select(1.0, 2.0, optics.foam_style == 2.0);
                    let energy = max(surf, min(1.0, length(flow)));
                    let foam_time = t / max(0.001, optics.foam_persistence_s);
                    let noise = ashfox_water_smooth_grad((p.xz - flow * t) * 4.0 + vec2<f32>(foam_time));
                    let front = 0.25 + 0.18 * sin(foam_time * 3.8 + 2. * noise.x);
                    let line = 1. - smoothstep(0., 0.34, abs(foam_depth - front));
                    coverage = select(0., contact * max(energy, 0.55) * smoothstep(0.1, 0.9, dot(noise, noise) + line * 0.5), foam_depth >= 0.);
                    let edge = max(in.channels.w, in.channels.y * 0.7);
                    if edge > 0.0 {
                        coverage += 0.7 * edge + 2.5 * water_churn(p.xz, edge, t, footprint);
                    }
                }
                color = mix(color, optics.foam_color * (sun + sky), saturate(coverage * optics.foam_strength));
            }
        }
        if dot(optics.emission, optics.emission) > 0.0 {
            // Compress the film at the outlet and tear it open over the crest.
            let compression = 1.0 - smoothstep(0.0, 2.0, foot);
            let face_uv = vec2<f32>(across, travel * 1.9 - compression * 1.5 - t * optics.flow_speed_mps * 1.5);
            let film = select(p.xz - flow * t, face_uv, sheet);
            let cell = floor(film * 16.0) / 16.0;
            let ridge = water_noise(cell * 1.65) + 0.32 * water_noise(cell * 4.5);
            let opening = select(in.channels.w, 1.0 - smoothstep(0.0, 1.25, drop), sheet);
            let crust = smoothstep(0.03, 0.225, abs(ridge - 0.65) - opening * 0.06);
            let transmission = exp(-optics.extinction_rgb * crust * 0.54);
            // The scene supplies linear material RGB. Keep bloom in exposed HDR
            // like StandardMaterial with zero emissive exposure weight.
            color = mix(color * sqrt(transmission), color, transparent) + optics.emission * transmission * 2.4;
        }
        out.color = vec4<f32>(color, 1.0);
    }
    return out;
}
"#;

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `water.wgsl` as the single source of kernels.
pub fn build_water_extension_shader() -> Shader {
    let source = format!(
        "{WATER_EXT_HEADER}\n{DIELECTRIC_LIGHTING}\n{WATER_SHADER_WGSL}\n{WATER_EXT_ENTRY}"
    );
    Shader::from_wesl(source, "ashfox://look/water.wgsl")
}
