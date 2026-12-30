//! Canonical Ashfox physical sky radiance model and cubemap IBL generator.
//!
//! Matches `packages/library/sdk/three/adapters/v185/shaders/worldSky.frag.glsl` and
//! `packages/library/sdk/three/core/worldAtmoMath.ts` so background sky, directional
//! aerial fog in-scatter, specular reflections, and diffuse sky irradiance all derive
//! from one single radiance authority.

use std::f32::consts::PI;

#[cfg(feature = "render")]
use bevy::asset::RenderAssetUsages;
#[cfg(feature = "render")]
use bevy::image::{Image, ImageSampler};
#[cfg(feature = "render")]
use bevy::render::render_resource::{
    Extent3d, TextureDimension, TextureFormat, TextureViewDescriptor, TextureViewDimension,
};

/// WGSL counterpart of [`eval_physical_sky`] and [`eval_sun_disc`].
pub const ASHFOX_ATMOSPHERE_WGSL: &str = include_str!("atmosphere.wgsl");

/// Physical inputs in km, inverse km and radians.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanetProfile {
    /// Surface radius in km.
    pub radius_km: f32,
    /// Outer radius in km, above the surface.
    pub atmosphere_radius_km: f32,
    /// Rayleigh RGB scattering per km.
    pub rayleigh_per_km: [f32; 3],
    /// Rayleigh scale height in km.
    pub rayleigh_height_km: f32,
    /// Aerosol scattering per km.
    pub mie_scattering_per_km: f32,
    /// Aerosol extinction per km.
    pub mie_extinction_per_km: f32,
    /// Aerosol scale height in km.
    pub mie_height_km: f32,
    /// Ozone RGB absorption per km.
    pub ozone_absorption_per_km: [f32; 3],
    /// Altitude of peak ozone density in km.
    pub ozone_peak_km: f32,
    /// Half-width of triangular ozone layer in km.
    pub ozone_half_width_km: f32,
    /// Direct sun chromaticity at the reference elevation.
    pub sun_rgb: [f32; 3],
    /// Daylight sky fill chromaticity.
    pub sky_rgb: [f32; 3],
    /// Moonlight chromaticity.
    pub moon_rgb: [f32; 3],
    /// Night zenith tint in linear RGB.
    pub night_zenith: [f32; 3],
    /// Night horizon tint in linear RGB.
    pub night_horizon: [f32; 3],
    /// Lunar key elevation in degrees.
    pub moon_elevation_deg: f32,
    /// Twilight half-width in degrees.
    pub twilight_deg: f32,
    /// Fraction of direct light lost in a storm.
    pub storm_attenuation: f32,
    /// Solar angular radius in radians.
    pub sun_radius_rad: f32,
    /// Horizon refraction in radians.
    pub refraction_rad: f32,
}

impl PlanetProfile {
    pub(super) fn validate(&self) -> Result<(), super::LookError> {
        let thickness = self.atmosphere_radius_km - self.radius_km;
        if self
            .uniforms()
            .iter()
            .any(|v| !v.is_finite() || v.min_element() < 0. || v.max_element() > 1e12)
            || [
                self.sun_rgb,
                self.moon_rgb,
                self.sky_rgb,
                self.night_zenith,
                self.night_horizon,
            ]
            .into_iter()
            .flatten()
            .any(|x| !(0.0..=1e12).contains(&x))
            || !(0.0..=1.).contains(&self.storm_attenuation)
            || !(0.0..=90.).contains(&self.moon_elevation_deg)
            || self.twilight_deg <= 0.
            || self.twilight_deg > 90.
            || self.radius_km <= 0.
            || thickness <= 0.2
            || self.ozone_peak_km > thickness
            || self.ozone_peak_km <= 0.
            || self.mie_extinction_per_km < self.mie_scattering_per_km
            || self.rayleigh_height_km <= 0.
            || self.mie_height_km <= 0.
            || self.ozone_half_width_km <= 0.
            || self.sun_radius_rad < 0.0001
            || self.sun_radius_rad >= PI / 2.
            || self.refraction_rad >= PI / 2.
        {
            return Err(super::LookError::InvalidType {
                field: "atmosphere.planet",
                expected: "valid planet geometry and optical coefficients",
            });
        }
        Ok(())
    }
    pub(super) fn uniforms(&self) -> [bevy::math::Vec4; 4] {
        use bevy::math::{Vec3, Vec4};
        [
            Vec4::new(
                self.radius_km,
                self.atmosphere_radius_km,
                self.sun_radius_rad,
                self.refraction_rad,
            ),
            Vec3::from_array(self.rayleigh_per_km).extend(self.rayleigh_height_km),
            Vec4::new(
                self.mie_scattering_per_km,
                self.mie_extinction_per_km,
                self.mie_height_km,
                self.ozone_half_width_km,
            ),
            Vec3::from_array(self.ozone_absorption_per_km).extend(self.ozone_peak_km),
        ]
    }
}
const SKY_ZENITH_SCALE: f32 = 0.94;
const SKY_GROUND_SCALE: f32 = 0.42;
/// Elevations of the sky table, even in the square root of the view cosine, as in Three.js.
const SKY_TABLE_ROWS: usize = 64;
/// Texels of the sky table as the shader reads it: three terms per elevation, then the sun disc.
#[cfg(feature = "render")]
pub(crate) const SKY_TABLE_TEXELS: usize = SKY_TABLE_ROWS * 3 + 1;
/// Samples of the sky integral along the view and toward the sun: the converged counts of Three.js.
const SKY_VIEW_SAMPLES: u32 = 256;
const SKY_SUN_SAMPLES: u32 = 32;
/// Sun samples of the sun colour, which the sky table does not feed.
const DIRECT_SUN_SAMPLES: u32 = 3;

/// Single canonical sky radiance parameters derived once from an Ashfox look plan.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SkyParams {
    /// Resolved atmosphere and solar geometry.
    pub planet: PlanetProfile,
    /// Unit vector pointing toward the sun (`+Y` up, sky elevation).
    pub sun_dir: [f32; 3],
    /// Incident spectrum for sky scattering, scaled by the pack sky luminance.
    pub sun_color: [f32; 3],
    /// Direct normal illuminance, in linear RGB lux, for the visible disc and clouds.
    pub direct_normal: [f32; 3],
    /// Linear zenith tint (used for subtle night gradient and sky reference).
    pub zenith_linear: [f32; 3],
    /// Cosine-weighted mean radiance in RGB cd/m².
    pub diffuse_mean: [f32; 3],
    /// Linear horizon tint.
    pub horizon_linear: [f32; 3],
    /// Linear fog/haze color.
    pub haze_linear: [f32; 3],
    /// Linear lower-hemisphere ground bounce radiance.
    pub ground_linear: [f32; 3],
    /// Cool sky bounce fill normalized chromaticity.
    pub sky_bounce_linear: [f32; 3],
    /// Mie forward-scattering halo scalar (`>= 0`).
    pub mie_halo: f32,
    /// Low-sun alpenglow strength (`>= 0`).
    pub alpenglow: f32,
    /// Rain overcast haze factor in `[0, 1]`.
    pub rain_haze: f32,
    /// Cloud deck coverage in `[0, 1]`.
    pub cloud_coverage: f32,
    /// Cloud deck optical density (`>= 0`).
    pub cloud_density: f32,
    /// Cloud contrast (`>= 0`).
    pub cloud_contrast: f32,
    /// Cloud deck base altitude in meters.
    pub cloud_altitude: f32,
    /// Normalized daylight factor in `[0, 1]`.
    pub daylight: f32,
    /// Linear upper-hemisphere sky tint matching `worldAtmo.ts: hemi.color` (luma-normalized in day).
    pub hemi_sky_linear: [f32; 3],
    /// Unobstructed sky illuminance in lux for room openings.
    pub hemi_intensity: f32,
}

/// Scales the ground haze tint matching `worldAtmo.ts: SKY_GROUND_SCALE`.
pub const fn sky_ground_scale() -> f32 {
    SKY_GROUND_SCALE
}

/// Scales the sky zenith tint matching `worldAtmo.ts: SKY_ZENITH_SCALE`.
pub const fn sky_zenith_scale() -> f32 {
    SKY_ZENITH_SCALE
}

fn clamp01(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

fn smooth01(a: f32, b: f32, x: f32) -> f32 {
    let t = clamp01((x - a) / (b - a));
    t * t * (3.0 - 2.0 * t)
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn len3(v: [f32; 3]) -> f32 {
    dot3(v, v).sqrt()
}

fn norm3(v: [f32; 3]) -> [f32; 3] {
    let l = len3(v);
    if l > 1e-6 {
        [v[0] / l, v[1] / l, v[2] / l]
    } else {
        [0.0, 1.0, 0.0]
    }
}

fn luma3(c: [f32; 3]) -> f32 {
    0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}

fn ray_dist(r: f32, mu: f32, target_r: f32) -> f32 {
    let disc = r * r * (mu * mu - 1.0) + target_r * target_r;
    (-r * mu + disc.max(0.0).sqrt()).max(0.0)
}

fn horizon_dip_rad(p: &PlanetProfile, height_km: f32) -> f32 {
    let h = height_km.max(0.0);
    let r = p.radius_km + h;
    ((h * (2.0 * p.radius_km + h)).max(0.0).sqrt() / r)
        .clamp(0.0, 1.0)
        .asin()
}

fn solar_disk_vis_from_dip(p: &PlanetProfile, dip: f32, sun_el: f32) -> f32 {
    let x = (sun_el + dip + p.refraction_rad) / p.sun_radius_rad;
    if x >= 1.0 {
        1.0
    } else if x <= -1.0 {
        0.0
    } else {
        clamp01(0.5 + (x * (1.0 - x * x).max(0.0).sqrt() + x.asin()) / PI)
    }
}

fn solar_disk_vis(p: &PlanetProfile, height_m: f32, sun_dir_y: f32) -> f32 {
    let dip = horizon_dip_rad(p, height_m.max(0.0) * 0.001);
    let sun_el = sun_dir_y.clamp(-1.0, 1.0).asin();
    solar_disk_vis_from_dip(p, dip, sun_el)
}

fn sun_optical_depth(p: &PlanetProfile, r: f32, mu_sun: f32, samples: u32) -> [f32; 3] {
    let t_sun = ray_dist(r, mu_sun, p.atmosphere_radius_km);
    let mut od = [0.0_f32; 3];
    for j in 0..samples {
        let u = (j as f32 + 0.5) / samples as f32;
        let t = t_sun * u * u;
        let ds = t_sun * (2.0 * u / samples as f32);
        let r_s = (r * r + 2.0 * r * t * mu_sun + t * t)
            .max(p.radius_km * p.radius_km)
            .sqrt();
        let alt = (r_s - p.radius_km).max(0.0);
        od[0] += (-alt / p.rayleigh_height_km).exp() * ds;
        od[1] += (-alt / p.mie_height_km).exp() * ds;
        od[2] += (1.0 - (alt - p.ozone_peak_km).abs() / p.ozone_half_width_km).max(0.0) * ds;
    }
    od
}

/// Slant atmospheric optical transmittance matching `worldAtmoMath.ts: sunOdTransAt`.
pub fn sun_od_trans_at(
    p: &PlanetProfile,
    height_m: f32,
    sun_el_rad: f32,
    mie_halo: f32,
) -> [f32; 3] {
    let h_km = height_m.max(0.0) * 0.001;
    let r = p.radius_km + h_km;
    let refrac_el = p.refraction_rad * (1.0 - smooth01(0.0, 0.25, sun_el_rad));
    let dip = horizon_dip_rad(p, h_km);
    let mu = (sun_el_rad + refrac_el).max(-dip).sin();
    let od = sun_optical_depth(p, r, mu, DIRECT_SUN_SAMPLES);
    let beta_m_ext = p.mie_extinction_per_km * (0.65 + mie_halo.clamp(0.0, 2.0) * 1.45);
    [0, 1, 2].map(|k| {
        (-(p.rayleigh_per_km[k] * od[0]
            + beta_m_ext * od[1]
            + p.ozone_absorption_per_km[k] * od[2])
            .min(40.0))
        .exp()
    })
}

fn rayleigh_phase(cos_theta: f32) -> f32 {
    0.059_683_1 * (1.0 + cos_theta * cos_theta)
}

fn mie_phase(cos_theta: f32, g: f32) -> f32 {
    let g2 = g * g;
    0.119_366_2 * (1.0 - g2) * (1.0 + cos_theta * cos_theta)
        / ((2.0 + g2) * (1.0 + g2 - 2.0 * g * cos_theta).max(0.001).powf(1.5))
}

/// What depends on the elevation of the view: Rayleigh, Mie, and what takes no phase (multiple
/// scattering and night radiance).
type SkyTerms = [[f32; 3]; 3];

/// CPU counterpart of `ashfoxSkyTerms` at the converged sample counts.
fn sky_terms(elevation_y: f32, sun_dir_y: f32, params: &SkyParams) -> SkyTerms {
    let p = &params.planet;
    let mu = elevation_y.clamp(0.001, 1.0);
    let night_scale = 1.0 - smooth01(-0.18, 0.06, sun_dir_y);
    let night_radiance = if night_scale > 0.0 {
        let t = 1.0 - (-mu * 3.4).exp();
        [0, 1, 2].map(|k| lerp(params.horizon_linear[k], params.zenith_linear[k], t) * night_scale)
    } else {
        [0.0; 3]
    };
    if solar_disk_vis(p, (p.atmosphere_radius_km - p.radius_km) * 1000., sun_dir_y) <= 0.0001 {
        return [[0.0; 3], [0.0; 3], night_radiance];
    }

    let r0 = p.radius_km + 0.2;
    let t_max = ray_dist(r0, mu, p.atmosphere_radius_km);
    let mie_scale = 0.65 + params.mie_halo.clamp(0.0, 2.0) * 1.45;
    let beta_m_scat = p.mie_scattering_per_km * mie_scale;
    let beta_m_ext = p.mie_extinction_per_km * mie_scale;

    let sun_el = sun_dir_y.clamp(-1.0, 1.0).asin();
    let refrac_el = p.refraction_rad * (1.0 - smooth01(0.0, 0.25, sun_el));
    let sun_refrac_el = sun_el + refrac_el;
    let sin_sun_refrac = sun_refrac_el.sin();
    let sun_always_vis = sun_el + p.refraction_rad >= p.sun_radius_rad;

    let mut sum_r = [0.0_f32; 3];
    let mut sum_m = [0.0_f32; 3];
    let mut od_view = [0.0_f32; 3];
    for i in 0..SKY_VIEW_SAMPLES {
        let s0 = i as f32 / SKY_VIEW_SAMPLES as f32;
        let s1 = (i + 1) as f32 / SKY_VIEW_SAMPLES as f32;
        let t0 = t_max * s0 * s0;
        let t1 = t_max * s1 * s1;
        let t_mid = 0.5 * (t0 + t1);
        let ds = t1 - t0;
        let r = (r0 * r0 + 2.0 * r0 * t_mid * mu + t_mid * t_mid)
            .max(p.radius_km * p.radius_km)
            .sqrt();
        let alt = (r - p.radius_km).max(0.0);
        let d_r = (-alt / p.rayleigh_height_km).exp() * ds;
        let d_m = (-alt / p.mie_height_km).exp() * ds;
        let d_o = (1.0 - (alt - p.ozone_peak_km).abs() / p.ozone_half_width_km).max(0.0) * ds;
        od_view[0] += d_r;
        od_view[1] += d_m;
        od_view[2] += d_o;

        let mut sun_vis = 1.0;
        let mut mu_sc = sin_sun_refrac;
        if !sun_always_vis {
            let sin_dip = ((alt * (2.0 * p.radius_km + alt)).max(0.0).sqrt() / r).clamp(0.0, 1.0);
            let dip = sin_dip.asin();
            sun_vis = solar_disk_vis_from_dip(p, dip, sun_el);
            if sun_refrac_el < -dip {
                mu_sc = -sin_dip;
            }
        }
        if sun_vis > 0.0001 {
            let od_sun = sun_optical_depth(p, r, mu_sc, SKY_SUN_SAMPLES);
            let ox = od_view[0] + od_sun[0];
            let oy = od_view[1] + od_sun[1];
            let oz = od_view[2] + od_sun[2];
            for k in 0..3 {
                let tau = (p.rayleigh_per_km[k] * ox
                    + beta_m_ext * oy
                    + p.ozone_absorption_per_km[k] * oz)
                    .min(40.0);
                let trans = (-tau).exp() * sun_vis;
                sum_r[k] += trans * d_r;
                sum_m[k] += trans * d_m;
            }
        }
    }

    let sun_luma = luma3(params.sun_color).max(0.);
    let r_term = [0, 1, 2].map(|k| sum_r[k] * p.rayleigh_per_km[k] * 18.0 * sun_luma);
    let m_term = [0, 1, 2].map(|k| sum_m[k] * (beta_m_scat * 18.0 * params.sun_color[k]));
    let od_z = sun_optical_depth(p, r0, sin_sun_refrac.max(0.25), SKY_SUN_SAMPLES);
    let ms_gate = smooth01(-0.08, 0.12, sun_dir_y);
    let ms_scale = sun_luma * (18.0 * 0.059_683_1 * 0.9 * 0.65) * ms_gate;
    let peak = p.rayleigh_per_km.into_iter().fold(1e-8_f32, f32::max);
    let ms_term = [0, 1, 2].map(|k| {
        let tr_z =
            (-(p.rayleigh_per_km[k] * od_z[0] * 0.3 + beta_m_ext * od_z[1] * 0.3).min(40.0)).exp();
        (1.0 - (-(p.rayleigh_per_km[k] * od_view[0]).min(40.0)).exp())
            * (p.rayleigh_per_km[k] / peak)
            * tr_z
            * ms_scale
    });
    // Horizon chromaticity follows optical depth, preserving each order's luminance.
    let path = 1. - (-luma3(p.rayleigh_per_km) * od_view[0] - beta_m_ext * od_view[1]).exp();
    let low = path * (1. - smooth01(0.10, 0.38, sun_dir_y));
    let horizon_y = luma3(params.horizon_linear);
    let tint = |term: [f32; 3]| {
        if horizon_y <= 0. {
            return term;
        }
        let scale = luma3(term) / horizon_y;
        [0, 1, 2].map(|k| lerp(term[k], params.horizon_linear[k] * scale, low))
    };
    let ms = tint(ms_term);
    let rest = [0, 1, 2].map(|k| ms[k] + night_radiance[k]);
    [tint(r_term), tint(m_term), rest]
}

/// CPU counterpart of `ashfoxSkyFromTerms`: the phases of one direction.
fn sky_from_terms(d: [f32; 3], params: &SkyParams, [r_term, m_term, rest]: SkyTerms) -> [f32; 3] {
    let sun_dir = norm3(params.sun_dir);
    let mu = d[1].clamp(0.001, 1.0);
    let cos_theta = dot3(d, sun_dir).clamp(-1.0, 1.0);
    let phase_r = rayleigh_phase(cos_theta);
    let r_len = len3(r_term);
    let m_len = len3(m_term);
    let mie_ratio = m_len / (r_len + m_len).max(0.0001);
    let mie_g = (0.76 + 0.06 * smooth01(0.18, 0.45, mie_ratio)).clamp(0.72, 0.86);
    let phase_m = mie_phase(cos_theta, mie_g);
    let low_horizon = (-mu * 5.5).exp()
        * smooth01(-0.08, 0.04, sun_dir[1])
        * smooth01(0.38, 0.10, sun_dir[1])
        * params.alpenglow.clamp(0.0, 1.5);
    let c_pos = cos_theta.max(0.0);
    let glow = low_horizon * c_pos * c_pos;
    let glow_tint = [0.24, 0.11, 0.03];
    [0, 1, 2].map(|k| {
        (r_term[k] * phase_r
            + m_term[k] * phase_m
            + rest[k]
            + params.sun_color[k] * glow_tint[k] * glow)
            .max(0.0)
    })
}

/// Match the cosine-weighted mean of the disc-free dome to the pack.
/// Integrate half rings by symmetry about the solar meridian.
pub(crate) fn normalize_sky(sky: &mut SkyParams, luminance: f32) {
    let y = sky.sun_dir[1];
    if luminance == 0. {
        return;
    }
    let meridian = SkyParams {
        sun_dir: [(1. - y * y).max(0.).sqrt(), y, 0.],
        ..*sky
    };
    let mut sum = [0.; 3];
    const N: u32 = 24;
    for i in 0..N {
        let mu = (i as f32 + 0.5) / N as f32;
        let terms = sky_terms(mu, y, &meridian);
        let h = (1. - mu * mu).sqrt();
        for j in 0..N {
            let (sin, cos) = ((j as f32 + 0.5) * PI / N as f32).sin_cos();
            let color = sky_from_terms([h * cos, mu, h * sin], &meridian, terms);
            sum = [0, 1, 2].map(|i| sum[i] + 2. * mu * color[i]);
        }
    }
    let total = luma3(sum);
    if total > 0. {
        sky.diffuse_mean = sum.map(|c| c * luminance / total);
        let scale = luminance * (N * N) as f32 / total;
        for rgb in [
            &mut sky.sun_color,
            &mut sky.zenith_linear,
            &mut sky.horizon_linear,
        ] {
            *rgb = rgb.map(|c| c * scale);
        }
    }
}

/// Evaluates canonical physical sky scattering (Rayleigh + Mie + ozone + 2nd-order MS + night base)
/// of one direction.
///
/// CPU counterpart of `ashfoxEvalPhysicalSky` in `worldSky.frag.glsl` and `atmosphere.wgsl`.
pub fn eval_physical_sky(dir: [f32; 3], params: &SkyParams) -> [f32; 3] {
    let d = norm3(dir);
    let terms = sky_terms(d[1], norm3(params.sun_dir)[1], params);
    sky_from_terms(d, params, terms)
}

/// The sky of one set of inputs: its terms by elevation, which the background and the fog read per
/// pixel, and what the sun disc takes from the sun path.
#[derive(Debug, Clone)]
pub struct SkyTable {
    params: SkyParams,
    rows: [SkyTerms; SKY_TABLE_ROWS],
    disc: [f32; 4],
}

impl SkyTable {
    /// Integrates the sky of `params` at every elevation of the table.
    pub fn new(params: &SkyParams) -> Self {
        let sun_y = norm3(params.sun_dir)[1];
        let rows = std::array::from_fn(|row| {
            let s = row as f32 / (SKY_TABLE_ROWS - 1) as f32;
            sky_terms(0.001 + 0.999 * s * s, sun_y, params)
        });
        Self {
            params: *params,
            rows,
            disc: sun_disc_terms(params),
        }
    }

    /// [`eval_physical_sky`] read from the table, as the shader reads it.
    pub fn scatter(&self, dir: [f32; 3]) -> [f32; 3] {
        let d = norm3(dir);
        let at = ((d[1] - 0.001) / 0.999).clamp(0.0, 1.0).sqrt() * (SKY_TABLE_ROWS - 1) as f32;
        let low = (at as usize).min(SKY_TABLE_ROWS - 2);
        let (a, b, f) = (self.rows[low], self.rows[low + 1], at - low as f32);
        let terms = std::array::from_fn(|t| [0, 1, 2].map(|k| lerp(a[t][k], b[t][k], f)));
        sky_from_terms(d, &self.params, terms)
    }

    /// The table in the order of the shader uniform.
    #[cfg(feature = "render")]
    pub(crate) fn texels(&self) -> [[f32; 4]; SKY_TABLE_TEXELS] {
        std::array::from_fn(|i| match self.rows.as_flattened().get(i) {
            Some([r, g, b]) => [*r, *g, *b, 0.0],
            None => self.disc,
        })
    }
}

/// Evaluates full sky-sphere radiance including lower hemisphere, rain mist, and optional sun disc.
pub fn eval_sky_sphere(dir: [f32; 3], table: &SkyTable, include_sun_disc: bool) -> [f32; 3] {
    let params = &table.params;
    let d = norm3(dir);
    let h = d[1];
    let storm = clamp01(params.rain_haze);
    let day_haze = smooth01(-0.12, 0.06, params.sun_dir[1]);
    let scatter = table.scatter(d);
    let ground_mix = 1.0 - smooth01(-0.04, 0.0, h);
    let mut col = [0, 1, 2].map(|k| {
        let hor = params.haze_linear[k];
        let below = lerp(hor, params.ground_linear[k], 0.45);
        lerp(scatter[k], below, ground_mix)
    });
    if include_sun_disc {
        let sun_d = sun_disc(d, params, table.disc);
        for k in 0..3 {
            col[k] += sun_d[k];
        }
    }
    if storm > 0.001 {
        let haze_luma = luma3(params.haze_linear);
        let scale = lerp(1., lerp(0.68, 0.36, storm), day_haze);
        let mist =
            [0, 1, 2].map(|k| lerp(params.haze_linear[k], haze_luma, 0.78 + 0.22 * storm) * scale);
        let band = (-h.max(0.0) * lerp(5.6, 3.8, storm)).exp();
        let w = (storm * 0.62 * band).clamp(0.0, 0.72);
        for k in 0..3 {
            col[k] = lerp(col[k], mist[k], w);
        }
    }
    col
}

/// What the disc takes from the sun path, the same for every direction: rgb transmittance and a Mie
/// depth. CPU counterpart of `ashfoxSunDiscTerms`.
fn sun_disc_terms(params: &SkyParams) -> [f32; 4] {
    let p = &params.planet;
    let mu_sun = norm3(params.sun_dir)[1].clamp(0.0, 1.0);
    let od_sun = sun_optical_depth(p, p.radius_km + 0.2, mu_sun, SKY_SUN_SAMPLES);
    let mie_scale = 0.65 + params.mie_halo.clamp(0.0, 2.0) * 1.45;
    let beta_m_ext = p.mie_extinction_per_km * mie_scale;
    let [r, g, b] = [0, 1, 2].map(|k| {
        let tau = (p.rayleigh_per_km[k] * od_sun[0]
            + beta_m_ext * od_sun[1]
            + p.ozone_absorption_per_km[k] * od_sun[2])
            .min(40.0);
        (-tau).exp()
    });
    [r, g, b, p.mie_scattering_per_km * mie_scale * od_sun[1]]
}

fn sun_disc(d: [f32; 3], params: &SkyParams, terms: [f32; 4]) -> [f32; 3] {
    let p = &params.planet;
    let sun_dir = norm3(params.sun_dir);
    let vis = solar_disk_vis(p, 0.0, sun_dir[1]) * smooth01(-0.004, 0.02, d[1]);
    if vis <= 0.0001 {
        return [0.0; 3];
    }
    let cos_theta = dot3(d, sun_dir).clamp(-1.0, 1.0);
    let radius2 = p.sun_radius_rad * p.sun_radius_rad;
    let outer_cos = 1. - 30.007 * radius2;
    let inner_cos = 1. - 8.31 * radius2;
    let disc = smooth01(outer_cos, inner_cos, cos_theta);
    let mie_excess = (mie_phase(cos_theta, 0.94) - mie_phase(cos_theta, 0.78)).max(0.0);
    [0, 1, 2].map(|k| {
        let trans = lerp(1.0, terms[k], 0.55);
        let omega = 2. * PI * (1. - 0.5 * (outer_cos + inner_cos));
        params.direct_normal[k] * (disc / omega + trans * mie_excess * terms[3]) * vis
    })
}

/// Evaluates the energy-bounded solar disc and forward Mie excess matching `worldSky.frag.glsl`.
pub fn eval_sun_disc(dir: [f32; 3], params: &SkyParams) -> [f32; 3] {
    sun_disc(norm3(dir), params, sun_disc_terms(params))
}

/// Converts IEEE 754 `f32` to `f16` bits for `Rgba16Float` cubemap baking (no extra crate).
pub fn f32_to_f16_bits(value: f32) -> u16 {
    let bits = value.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xff) as i32;
    let mant = bits & 0x007f_ffff;
    if exp == 0xff {
        return sign | 0x7c00 | if mant != 0 { 0x0200 } else { 0 };
    }
    let new_exp = exp - 127 + 15;
    if new_exp >= 31 {
        return sign | 0x7c00;
    }
    if new_exp <= 0 {
        if new_exp < -10 {
            return sign;
        }
        let m = (mant | 0x0080_0000) >> (1 - new_exp + 13);
        return sign | m as u16;
    }
    sign | ((new_exp as u16) << 10) | ((mant >> 13) as u16)
}

/// Matches Bevy `bevy_pbr::render::utils::sample_cube_dir` with `dir.z = -dir.z` convention.
#[cfg(feature = "render")]
fn cube_face_world_dir(face: usize, u: f32, v: f32) -> [f32; 3] {
    let x = 2.0 * u - 1.0;
    let y = 2.0 * v - 1.0;
    let mut d = match face {
        0 => [1.0, -y, -x],  // +X
        1 => [-1.0, -y, x],  // -X
        2 => [x, 1.0, y],    // +Y
        3 => [x, -1.0, -y],  // -Y
        4 => [x, -y, 1.0],   // +Z
        _ => [-x, -y, -1.0], // -Z
    };
    // Invert Z to match `environment_map.wesl` left-handed cubemap lookup.
    d[2] = -d[2];
    norm3(d)
}

#[cfg(feature = "render")]
fn pack_rgba16f(dst: &mut Vec<u8>, rgb: [f32; 3]) {
    for c in [
        rgb[0].clamp(0.0, 65504.0),
        rgb[1].clamp(0.0, 65504.0),
        rgb[2].clamp(0.0, 65504.0),
        1.0,
    ] {
        dst.extend_from_slice(&f32_to_f16_bits(c).to_le_bytes());
    }
}

/// Builds matching Bevy `EnvironmentMapLight` diffuse and specular `Rgba16Float` cubemaps
/// directly from [`eval_sky_sphere`].
///
/// The diffuse map stores cosine-weighted average radiance `(1/pi) * integral(L * max(n.w, 0) dw)`
/// matching Bevy's `environment_map.wesl` (`out.diffuse = (FmsEms + kD) * radiances.irradiance`).
#[cfg(feature = "render")]
pub(crate) fn build_sky_cubemap_images(
    table: &SkyTable,
    spec_size: u32,
    diff_size: u32,
) -> (Image, Image) {
    let spec_s = spec_size.max(4).next_power_of_two();
    let diff_s = diff_size.max(4).next_power_of_two();
    let mip_levels = (spec_s.trailing_zeros() + 1).clamp(1, 5);
    // Bake mip 0 specular cubemap from the canonical sky sphere (the directional light supplies the disc).
    let mut mips: Vec<(u32, Vec<[f32; 3]>)> = Vec::with_capacity(mip_levels as usize);
    let mut base = Vec::with_capacity(6 * (spec_s * spec_s) as usize);
    for face in 0..6 {
        for py in 0..spec_s {
            let v = (py as f32 + 0.5) / spec_s as f32;
            for px in 0..spec_s {
                let u = (px as f32 + 0.5) / spec_s as f32;
                let dir = cube_face_world_dir(face, u, v);
                let mut col = eval_sky_sphere(dir, table, false);
                for c in &mut col {
                    *c = c.min(65504.);
                }
                base.push(col);
            }
        }
    }
    mips.push((spec_s, base));
    // Box-filter downsampled specular mip chain matching rough-to-smooth prefiltering.
    for lvl in 1..mip_levels {
        let (prev_s, ref prev) = mips[(lvl - 1) as usize];
        let cur_s = (prev_s / 2).max(1);
        let mut cur = Vec::with_capacity(6 * (cur_s * cur_s) as usize);
        for face in 0..6 {
            let f_off = face * (prev_s * prev_s) as usize;
            for py in 0..cur_s {
                for px in 0..cur_s {
                    let mut sum = [0.0_f32; 3];
                    for dy in 0..2 {
                        for dx in 0..2 {
                            let sx = (px * 2 + dx).min(prev_s - 1);
                            let sy = (py * 2 + dy).min(prev_s - 1);
                            let p = prev[f_off + (sy * prev_s + sx) as usize];
                            for k in 0..3 {
                                sum[k] += p[k];
                            }
                        }
                    }
                    cur.push(sum.map(|c| c * 0.25));
                }
            }
        }
        mips.push((cur_s, cur));
    }

    // Bevy expects mip-contiguous per face or standard cubemap layout:
    // wgpu `TextureDataOrder::LayerMajor` (default in Image::new) expects face 0 [mip0..mipN], face 1 [mip0..mipN], ...
    let mut spec_bytes = Vec::new();
    for face in 0..6 {
        for (sz, buf) in &mips {
            let f_off = face * (sz * sz) as usize;
            for p in &buf[f_off..f_off + (sz * sz) as usize] {
                pack_rgba16f(&mut spec_bytes, *p);
            }
        }
    }
    let mut spec_img = Image::new(
        Extent3d {
            width: spec_s,
            height: spec_s,
            depth_or_array_layers: 6,
        },
        TextureDimension::D2,
        vec![0u8; 6 * (spec_s * spec_s) as usize * 8],
        TextureFormat::Rgba16Float,
        RenderAssetUsages::RENDER_WORLD,
    );
    spec_img.texture_descriptor.usage |=
        bevy::render::render_resource::TextureUsages::STORAGE_BINDING;
    spec_img.texture_descriptor.mip_level_count = mip_levels;
    spec_img.data = Some(spec_bytes);
    spec_img.texture_view_descriptor = Some(TextureViewDescriptor {
        dimension: Some(TextureViewDimension::Cube),
        ..Default::default()
    });
    spec_img.sampler = ImageSampler::linear();

    // Pre-sample sky directions once over a low-discrepancy Fibonacci sphere for fast cosine convolution.
    const SAMPLES: usize = 128;
    let golden = PI * (3.0 - 5.0_f32.sqrt());
    let mut sample_dirs = [[0.0_f32; 3]; SAMPLES];
    let mut sample_rads = [[0.0_f32; 3]; SAMPLES];
    for i in 0..SAMPLES {
        let y = 1.0 - ((i as f32 + 0.5) / SAMPLES as f32) * 2.0;
        let rad = (1.0 - y * y).max(0.0).sqrt();
        let phi = golden * i as f32;
        let dir = [phi.cos() * rad, y, phi.sin() * rad];
        sample_dirs[i] = dir;
        let col = eval_sky_sphere(dir, table, false);
        sample_rads[i] = col;
    }
    let mut diff_bytes = Vec::with_capacity(6 * (diff_s * diff_s) as usize * 8);
    for face in 0..6 {
        for py in 0..diff_s {
            let v = (py as f32 + 0.5) / diff_s as f32;
            for px in 0..diff_s {
                let u = (px as f32 + 0.5) / diff_s as f32;
                let n = cube_face_world_dir(face, u, v);
                let mut acc = [0.0_f32; 3];
                let mut wsum = 0.0_f32;
                for i in 0..SAMPLES {
                    let w = dot3(n, sample_dirs[i]).max(0.0);
                    if w > 0.0 {
                        for k in 0..3 {
                            acc[k] += sample_rads[i][k] * w;
                        }
                        wsum += w;
                    }
                }
                pack_rgba16f(&mut diff_bytes, acc.map(|v| v / wsum));
            }
        }
    }
    let mut diff_img = Image::new(
        Extent3d {
            width: diff_s,
            height: diff_s,
            depth_or_array_layers: 6,
        },
        TextureDimension::D2,
        diff_bytes,
        TextureFormat::Rgba16Float,
        RenderAssetUsages::RENDER_WORLD,
    );
    diff_img.texture_view_descriptor = Some(TextureViewDescriptor {
        dimension: Some(TextureViewDimension::Cube),
        ..Default::default()
    });
    diff_img.sampler = ImageSampler::linear();
    (diff_img, spec_img)
}
