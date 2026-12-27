//! Bevy 0.20.1 `MaterialExtension` binding `water.wgsl` onto exported water meshes.
//!
//! Uses `ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>` with analytic multiscale
//! ripples (zero legacy normal-map texture), IOR-1.333 Fresnel (grazing limit 1.0), and
//! Beer-Lambert optical absorption driven by [`AshfoxLookPlan`].

use crate::materials::{WATER_IOR, WATER_SHADER_WGSL, bevy_reflectance_from_ior};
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
    /// Authored underwater clarity.
    pub underwater_clarity: f32,
}

impl From<&AshfoxWaterBody> for AshfoxWaterOptics {
    fn from(body: &AshfoxWaterBody) -> Self {
        Self {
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
            underwater_clarity: body.underwater_clarity,
        }
    }
}

/// One draw has at most one body per kind. The tile vertices address this table.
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
    /// Daylight scalar in `[0, 1]`.
    pub daylight: f32,
    /// Precipitation intensity in `[0, 1]`.
    pub rain_intensity: f32,
    /// Unit vector pointing toward the primary sun/moon.
    pub sun_dir: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad0: f32,
    /// Linear sun/moon color irradiance multiplier.
    pub sun_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad1: f32,
    /// Linear zenith sky color used for analytic reflection.
    pub sky_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad2: f32,
    /// Linear horizon color used for analytic reflection.
    pub horizon_color: Vec3,
    /// Struct padding for 16-byte WGSL alignment.
    pub _pad3: f32,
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
            daylight: 1.0,
            rain_intensity: 0.0,
            sun_dir: Vec3::new(0.45, 0.78, -0.42).normalize(),
            _pad0: 0.0,
            sun_color: Vec3::new(1.0, 0.96, 0.88),
            _pad1: 0.0,
            sky_color: Vec3::new(0.11, 0.29, 0.65),
            _pad2: 0.0,
            horizon_color: Vec3::new(0.56, 0.73, 0.91),
            _pad3: 0.0,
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
        for (slot, body) in self.bodies.iter_mut().zip(&plan.water) {
            *slot = body.into();
        }
        let to_sun = (-plan.sun.light_forward.as_vec3()).normalize_or(Vec3::Y);
        self.sun_dir = to_sun;
        let [sr, sg, sb] = plan.sun.linear_rgb;
        self.daylight = plan.sky.daylight;
        // Direct illuminance in lux and sky luminance in cd/m² share the view exposure.
        let sun_lux = plan.sun.illuminance_lux.max(0.0);
        self.sun_color = Vec3::new(sr, sg, sb) * sun_lux;
        [self.horizon_color, self.sky_color] = plan.sky_reflection.map(Vec3::from_array);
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
    fn fragment_shader() -> ShaderRef {
        ShaderRef::Handle(WATER_EXT_SHADER_HANDLE.clone())
    }
}

/// Public extended material alias bound to `world_water` and `world_water_cascade` meshes.
pub type AshfoxWaterMaterial = ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>;

const WATER_EXT_HEADER: &str = r#"
import bevy_pbr::render::{
    forward_io::{VertexOutput, FragmentOutput},
    mesh_view_bindings::view,
    pbr_fragment::pbr_input_from_standard_material,
    pbr_functions::main_pass_post_lighting_processing,
    view_transformations::{depth_ndc_to_view_z, frag_coord_to_ndc, position_ndc_to_world},
};
import bevy_pbr::prepass::utils::prepass_depth;
@if(VIEW_TRANSMISSION_TEXTURE)
import bevy_pbr::transmission::specular_transmissive_light;

@group(3) @binding(100)
var<uniform> water: AshfoxWaterParams;
"#;

const WATER_EXT_ENTRY: &str = r#"
fn ashfox_water_ggx(n: vec3<f32>, v: vec3<f32>, l: vec3<f32>, roughness: f32) -> f32 {
    let a = max(roughness * roughness, 0.002);
    let nl = dot(n, l);
    let nv = dot(n, v);
    let hv = v + l;
    let hh = dot(hv, hv);
    if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
        return 0.0;
    }
    let nh = clamp(dot(n, hv) / sqrt(hh), 0.0, 1.0);
    let a2 = a * a;
    let d = nh * nh * (a2 - 1.0) + 1.0;
    let k = a * 0.5;
    let vis = 0.25 / ((min(nl, 1.0) * (1.0 - k) + k) * (max(min(nv, 1.0), 0.0001) * (1.0 - k) + k));
    return a2 / (3.14159265 * d * d) * vis * min(nl, 1.0);
}

@fragment
fn fragment(
    vertex_output: VertexOutput,
    @builtin(front_facing) is_front: bool,
) -> FragmentOutput {
    // Water has one way to draw: the scene behind it and the depth of that scene. A view without
    // both gets no water.
    @if(!(DEPTH_PREPASS && VIEW_TRANSMISSION_TEXTURE))
    discard;
    let in = vertex_output;
    let pbr_input = pbr_input_from_standard_material(in, is_front);
    let world_p = in.world_position.xz;
    let footprint = clamp(max(length(dpdx(world_p)), length(dpdy(world_p))), 0.0, 4.0);
    var slot = water.body_index;
    var current = vec2<f32>(0.0);
    var channels = vec4<f32>(0.0);
    @if(VERTEX_UVS_B && VERTEX_COLORS) {
        slot = u32(round(in.uv_b.y));
        let turns = in.uv_b.x;
        let angle = turns * 6.2831853;
        current = select(vec2<f32>(0.0), vec2<f32>(cos(angle), sin(angle)), turns > 0.0);
        channels = in.color;
    }
    let optics = water.bodies[slot];
    let t = water.time * optics.wave_clock;
    let flow = current * optics.flow_speed_mps;
    let depth = channels.x / 64.0;
    var surface = vec2<f32>(0.0);
    @if(VERTEX_UVS_A) {
        surface = in.uv;
    }
    let cascade = max(channels.y, max(channels.z, channels.w));
    let rip = ashfox_eval_world_ripple_normal(world_p - flow * water.time, vec2<f32>(0.0), t, optics.ripple_slope, footprint);
    let k = 6.2831853 / max(optics.wave_length_m, 0.001);
    let axis = vec2<f32>(0.860129, 0.510077);
    let phase = k * dot(axis, world_p) - sqrt(9.81 * k) * t;
    let swell = select(0.0, optics.wave_amplitude_m * k * surface.y * smoothstep(0.05, 0.95, depth), optics.wave_length_m > 0.0);
    let slope = axis * swell * cos(phase) / max(0.1, 1.0 - optics.wave_steepness * sin(phase));
    let rain = select(0.0, water.rain_intensity, water.ripple_rate > 0.0);
    let drops = ashfox_water_smooth_grad(world_p * 9.0 + vec2<f32>(water.ripple_phase)) * rain * 0.035;
    let geom_n = normalize(in.world_normal);
    var n = normalize(rip.xyz + vec3<f32>(drops.x - slope.x, 0.0, drops.y - slope.y));
    if (abs(geom_n.y) < 0.95) {
        n = normalize(geom_n + vec3<f32>(rip.x, 0.0, rip.z) * 0.6);
    }
    let v = normalize(view.world_position - in.world_position.xyz);
    let cos_theta = max(dot(n, v), 0.0);
    let fresnel = ashfox_water_fresnel(cos_theta);
    let r = reflect(-v, n);
    let ry = max(r.y, 0.0);
    let refl_sky = mix(water.horizon_color, water.sky_color, pow(ry, 0.55)) * view.exposure;
    let l = normalize(water.sun_dir);
    let sun_irrad = water.sun_color * (view.exposure / 3.14159265);
    let sky_irrad = mix(water.horizon_color, water.sky_color, 0.5) * view.exposure;

    var view_path_m = 0.0;
    @if(DEPTH_PREPASS) {
        // Reverse Z: the opaque depth behind this fragment is the smaller one, zero is the far end.
        let bed_d = max(prepass_depth(in.position, 0u), 0.0000001);
        if (bed_d < in.position.z) {
            let bed_p = position_ndc_to_world(vec3<f32>(frag_coord_to_ndc(in.position).xy, bed_d));
            view_path_m = distance(bed_p, in.world_position.xyz);
        }
    }
    let vert_depth_m = view_path_m * max(abs(v.y), 0.08);
    let sun_path_m = vert_depth_m / max(abs(l.y), 0.18);
    let deep_t = ashfox_water_smoothstep(0.35, 3.2, select(vert_depth_m, depth, depth > 0.0));
    let ext = mix(optics.shore_extinction_rgb, optics.extinction_rgb, deep_t);
    let transmit = ashfox_water_transmittance(ext, view_path_m, sun_path_m);
    var body = ashfox_water_body(vec3<f32>(0.0), optics.scatter_albedo, sun_irrad * max(l.y, 0.0), sky_irrad, transmit);
    let underwater = view.world_position.y < in.world_position.y && abs(geom_n.y) > 0.95;
    if (underwater) {
        let ray = ashfox_water_smooth_grad(world_p - l.xz * vert_depth_m + vec2<f32>(t * 0.08));
        let clarity = exp(-distance(view.world_position, in.world_position.xyz) * (1.0 - optics.underwater_clarity));
        body += sun_irrad * (max(l.y, 0.0) * optics.god_ray_strength * clarity * dot(ray, ray));
    }
    let far = smoothstep(0.0, max(0.001, optics.toksvig_dist_meters), distance(view.world_position, in.world_position.xyz));
    let rough = min(sqrt(optics.roughness * optics.roughness + rip.w) + far * optics.toksvig_roughness_gain * rip.w, 1.0);
    let sun_glint = sun_irrad * (ashfox_water_ggx(n, v, l, rough) * fresnel);
    // Colour = in-scatter + reflection + scene behind * transmittance, written once.
    // `refl_sky`, `body`, and `sun_glint` are already in post-exposure linear units.
    var color = refl_sky * fresnel + body * (1.0 - fresnel) + sun_glint;
    @if(VIEW_TRANSMISSION_TEXTURE) {
        let at = in.position.xyz;
        let view_z = depth_ndc_to_view_z(at.z);
        let facing = select(-n, n, dot(n, v) >= 0.0);
        var bed = transmit * (1.0 - fresnel);
        if (optics.caustic_strength > 0.0 && l.y > 0.0) {
            let cell = ashfox_water_smooth_grad(world_p - l.xz * sun_path_m + vec2<f32>(t * 0.08));
            let focus = dot(cell, cell) * optics.caustic_strength * optics.clarity * l.y;
            bed *= 1.0 + focus * smoothstep(0.0, 0.06, vert_depth_m);
        }
        // Offset only the ripple component. The unperturbed ray stays on screen at grazing angles.
        let bend = (n - geom_n) * (optics.refraction_strength * min(view_path_m, 1.0) * cos_theta);
        let origin = in.world_position - vec4<f32>(bend, 0.0);
        // The scene `view_path_m` along the view ray. An index of 1 keeps the ray straight: a
        // bent one leaves the screen at grazing angles. F0 is zero, `bed` has the Fresnel share.
        color += view.exposure * specular_transmissive_light(origin, at, view_z, facing, v, vec3<f32>(0.0), 1.0, view_path_m, 0.0, bed, vec3<f32>(0.0));
    }
    let foam_time = t / max(0.001, optics.foam_persistence_s);
    // Shore contact follows the waterline, independent of the view through the water.
    let contact_m = mix(surface.x, vert_depth_m, channels.z);
    let contact = select(0.0, 1.0 - smoothstep(0.0, max(0.001, optics.foam_band_width_m), contact_m), optics.foam_band_width_m > 0.0);
    let crest = cascade * select(0.45, 1.0, optics.foam_style == 3.0);
    let shore = contact * select(1.0, 1.3, optics.foam_style == 2.0);
    let foam = select(0.0, max(shore, crest) * optics.foam_strength, optics.foam_style > 0.0);
    let coverage = foam * smoothstep(0.2, 0.8, ashfox_water_hash21(floor(world_p * 12.0 - flow * foam_time)));
    color = mix(color, optics.foam_color * (sun_irrad * max(l.y,0.0) + sky_irrad), clamp(coverage,0.0,1.0));
    var out: FragmentOutput;
    out.color = main_pass_post_lighting_processing(pbr_input, vec4<f32>(color, 1.0));
    return out;
}
"#;

/// Builds the Bevy 0.20.1 WESL shader asset wrapping `water.wgsl` as the single source of kernels.
pub fn build_water_extension_shader() -> Shader {
    let source = format!("{WATER_EXT_HEADER}\n{WATER_SHADER_WGSL}\n{WATER_EXT_ENTRY}");
    Shader::from_wesl(source, "ashfox://look/water.wgsl")
}
