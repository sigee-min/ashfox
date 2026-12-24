//! Bevy 0.20.1 `MaterialExtension` binding `water.wgsl` onto exported water meshes.
//!
//! Uses `ExtendedMaterial<StandardMaterial, AshfoxWaterExtension>` with analytic multiscale
//! ripples (zero legacy normal-map texture), IOR-1.333 Fresnel (grazing limit 1.0), and
//! Beer-Lambert optical absorption driven by [`AshfoxLookPlan`].

use crate::materials::{WATER_IOR, WATER_SHADER_WGSL, bevy_reflectance_from_ior};
use crate::{AshfoxLookPlan, AshfoxWaterBody, LookStage};
use bevy::asset::{Asset, Handle, uuid_handle};
use bevy::material::AlphaMode;
use bevy::math::{Vec2, Vec3};
use bevy::pbr::{ExtendedMaterial, MaterialExtension, StandardMaterial};
use bevy::reflect::TypePath;
use bevy::render::render_resource::{AsBindGroup, ShaderType};
use bevy::shader::{Shader, ShaderRef};

/// Fixed internal handle for the Bevy `MaterialExtension` shader built from `water.wgsl`.
pub const WATER_EXT_SHADER_HANDLE: Handle<Shader> =
    uuid_handle!("8c1e74f2-5b0d-4a39-9e62-7d3c1a40f812");

/// The way the current runs until a world states one for each place.
const FLOW_DIRECTION: Vec2 = Vec2::new(0.45, 0.18);
/// Ripples and drift of water that no body has stated, as the Three.js material draws it.
const NEUTRAL_RIPPLE_SLOPE: f32 = 0.065;
const NEUTRAL_FLOW_MPS: f32 = 0.45;

/// 16-byte-aligned uniform block matching `struct AshfoxWaterParams` in `water.wgsl`.
#[derive(Clone, Copy, Debug, PartialEq, ShaderType)]
pub struct AshfoxWaterParams {
    /// Per-channel deep-water Beer-Lambert extinction (`m⁻¹`).
    pub extinction_rgb: Vec3,
    /// Animation time in seconds.
    pub time: f32,
    /// Per-channel near-shore Beer-Lambert extinction (`m⁻¹`).
    pub shore_extinction_rgb: Vec3,
    /// Slope of the small ripples.
    pub ripple_slope: f32,
    /// Linear single-scatter albedo of the body.
    pub scatter_albedo: Vec3,
    /// Perceptual GGX roughness.
    pub roughness: f32,
    /// Surface flow direction and speed (`m/s`).
    pub flow: Vec2,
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
            extinction_rgb: Vec3::ZERO,
            time: 0.0,
            shore_extinction_rgb: Vec3::ZERO,
            ripple_slope: NEUTRAL_RIPPLE_SLOPE,
            scatter_albedo: Vec3::ZERO,
            roughness: 0.06,
            flow: FLOW_DIRECTION.normalize() * NEUTRAL_FLOW_MPS,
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
        self.extinction_rgb = Vec3::from_array(body.extinction_per_meter);
        self.shore_extinction_rgb = Vec3::from_array(body.shore_extinction_per_meter);
        self.scatter_albedo = Vec3::from_array(body.scatter_albedo);
        self.ripple_slope = body.ripple_slope;
        self.flow = FLOW_DIRECTION.normalize() * body.flow_speed_mps;
    }

    /// Updates optical lighting fields from the active [`AshfoxLookPlan`] and runtime rain intensity.
    pub fn apply_plan(&mut self, plan: &AshfoxLookPlan, time_s: f32, rain_intensity: f32) {
        self.time = time_s;
        let to_sun = (-plan.sun.light_forward.as_vec3()).normalize_or(Vec3::Y);
        self.sun_dir = to_sun;
        let [sr, sg, sb] = plan.sun.linear_rgb;
        self.daylight = match plan.stage {
            LookStage::Noon => 1.0,
            LookStage::GoldenHour => 0.55,
            LookStage::Dawn => 0.42,
            LookStage::Night => 0.0,
        };
        // Sun color in physical lux (shader multiplies by view.exposure); sky colors in post-exposure
        // linear units matching `aerial_agx.wgsl` directly.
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
        base.perceptual_roughness = base.perceptual_roughness.min(0.06);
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
    var pbr_input = pbr_input_from_standard_material(in, is_front);
    let world_p = in.world_position.xz;
    let footprint = clamp(max(length(dpdx(world_p)), length(dpdy(world_p))), 0.0, 4.0);
    let rip = ashfox_eval_world_ripple_normal(world_p, water.flow, water.time, water.ripple_slope, footprint);
    let geom_n = normalize(in.world_normal);
    var n = rip.xyz;
    if (abs(geom_n.y) < 0.95) {
        n = normalize(geom_n + vec3<f32>(rip.x, 0.0, rip.z) * 0.6);
    }
    let v = normalize(view.world_position - in.world_position.xyz);
    let cos_theta = max(dot(n, v), 0.0);
    let fresnel = ashfox_water_fresnel(cos_theta);
    let r = reflect(-v, n);
    let ry = max(r.y, 0.0);
    let refl_sky = mix(water.horizon_color, water.sky_color, pow(ry, 0.55));
    let l = normalize(water.sun_dir);
    let rain_overcast = clamp(water.rain_intensity * 0.55, 0.0, 0.65);
    let sun_irrad = (water.sun_color * (1.0 / 3.14159265)) * view.exposure * (ashfox_water_smoothstep(-0.04, 0.25, l.y) * (1.0 - rain_overcast * 0.65));
    let sky_irrad = mix(water.horizon_color, water.sky_color, 0.5) * (1.0 - rain_overcast * 0.35);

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
    let deep_t = ashfox_water_smoothstep(0.35, 3.2, vert_depth_m);
    let ext = mix(water.shore_extinction_rgb, water.extinction_rgb, deep_t);
    let transmit = ashfox_water_transmittance(ext, view_path_m, sun_path_m);
    let body = ashfox_water_body(vec3<f32>(0.0), water.scatter_albedo, sun_irrad * max(l.y, 0.0), sky_irrad, transmit);
    let rough = clamp(sqrt(water.roughness * water.roughness + rip.w), 0.02, 1.0);
    let sun_glint = sun_irrad * (ashfox_water_ggx(n, v, l, rough) * fresnel);
    // Colour = in-scatter + reflection + scene behind * transmittance, written once.
    // `refl_sky`, `body`, and `sun_glint` are already in post-exposure linear units.
    var color = refl_sky * fresnel + body * (1.0 - fresnel) + sun_glint;
    @if(VIEW_TRANSMISSION_TEXTURE) {
        let at = in.position.xyz;
        let view_z = depth_ndc_to_view_z(at.z);
        let facing = select(-n, n, dot(n, v) >= 0.0);
        let bed = transmit * (1.0 - fresnel);
        // The scene `view_path_m` along the view ray. An index of 1 keeps the ray straight: a
        // bent one leaves the screen at grazing angles. F0 is zero, `bed` has the Fresnel share.
        color += view.exposure * specular_transmissive_light(in.world_position, at, view_z, facing, v, vec3<f32>(0.0), 1.0, view_path_m, 0.0, bed, vec3<f32>(0.0));
    }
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
