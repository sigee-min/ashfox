//! One octahedron per distinct sky and observer. Core3d records each view in order,
//! so even different origins sharing a look can light their own draw through the same handles.

use super::{AerialUniform, AshfoxAerialAgxSettings};
use ashfox_bevy_foundation::AssetKey;
use bevy::{
    app::{App, Plugin},
    asset::Handle,
    ecs::{
        component::Component,
        entity::Entity,
        resource::Resource,
        schedule::IntoScheduleConfigs,
        system::{Commands, Res, ResMut},
    },
    image::Image,
    math::{UVec4, Vec3, Vec4},
    render::{
        Render, RenderApp, RenderSystems,
        extract_component::{ExtractComponent, ExtractComponentPlugin},
        render_asset::RenderAssets,
        render_resource::{binding_types::*, *},
        renderer::{RenderContext, RenderDevice, RenderQueue, ViewQuery},
        texture::GpuImage,
        view::ExtractedView,
    },
    shader::Shader,
};

// Four stops of headroom for the half-float sky and both environment maps.
pub(crate) const SKY_RADIANCE_UNIT: f32 = 16.;
const SIDE: u32 = 1026;
const STRIPS: u32 = 16;

/// The cache of the look owns the pair. Never write to a host environment.
#[derive(Component, Clone, ExtractComponent)]
#[extract_app(RenderApp)]
pub(crate) struct SkyCubemaps {
    pub diffuse: Handle<Image>,
    pub specular: Handle<Image>,
}

#[derive(Component, Clone, ExtractComponent, PartialEq)]
#[extract_app(RenderApp)]
pub(crate) struct SkyClock {
    pub key: AssetKey,
    pub preset: String,
    pub timeline_hash: u64,
    pub seconds: f64,
    pub period: f64,
    pub held: bool,
}

#[derive(ShaderType, Default)]
struct Tile {
    origin_unit: Vec4,
    rows: UVec4,
}

#[derive(ShaderType, Default)]
struct Moment {
    sun_slice: Vec4,
    direct_normal: Vec4,
    disc_terms: Vec4,
    zenith: Vec4,
    haze_unit: Vec4,
}

#[derive(Resource)]
struct Pipelines {
    bake: CachedComputePipelineId,
    bake_layout: BindGroupLayoutDescriptor,
    read: BindGroupLayoutDescriptor,
    output: BindGroupLayoutDescriptor,
    diffuse: CachedComputePipelineId,
    specular: CachedComputePipelineId,
    sampler: Sampler,
}

pub(super) fn install(app: &mut App) {
    ExtractComponentPlugin::<SkyClock>::default().build(app);
    ExtractComponentPlugin::<SkyCubemaps>::default().build(app);
    app.sub_app_mut(RenderApp)
        .init_resource::<SkyMaps>()
        .add_systems(Render, begin_frame.in_set(RenderSystems::PrepareBindGroups));
}

pub(super) fn init(
    commands: &mut Commands,
    device: &RenderDevice,
    cache: &PipelineCache,
    shader: &Handle<Shader>,
) -> BindGroupLayoutDescriptor {
    let read = BindGroupLayoutDescriptor::new(
        "ashfox_sky_map",
        &BindGroupLayoutEntries::sequential(
            ShaderStages::COMPUTE | ShaderStages::FRAGMENT,
            (
                sampler(SamplerBindingType::Filtering),
                texture_2d_array(TextureSampleType::Float { filterable: true }),
                uniform_buffer::<Moment>(false),
            ),
        ),
    );
    let bake_layout = BindGroupLayoutDescriptor::new(
        "ashfox_sky_bake",
        &BindGroupLayoutEntries::with_indices(
            ShaderStages::COMPUTE,
            (
                (0, uniform_buffer::<AerialUniform>(false)),
                (
                    3,
                    texture_storage_2d_array(
                        TextureFormat::Rgba16Float,
                        StorageTextureAccess::WriteOnly,
                    ),
                ),
                (4, uniform_buffer::<Tile>(false)),
            ),
        ),
    );
    let output = BindGroupLayoutDescriptor::new(
        "ashfox_sky_probe",
        &BindGroupLayoutEntries::with_indices(
            ShaderStages::COMPUTE,
            ((
                3,
                texture_storage_2d_array(
                    TextureFormat::Rgba16Float,
                    StorageTextureAccess::WriteOnly,
                ),
            ),),
        ),
    );
    let pipeline = |entry: &'static str, layout, def: &'static str| {
        cache.queue_compute_pipeline(ComputePipelineDescriptor {
            layout,
            shader: shader.clone(),
            shader_defs: vec![def.into()],
            entry_point: Some(entry.into()),
            ..Default::default()
        })
    };
    let probe = |entry| pipeline(entry, vec![output.clone(), read.clone()], "SKY_PROBE");
    commands.insert_resource(Pipelines {
        bake: pipeline("bake_sky", vec![bake_layout.clone()], "SKY_BAKE"),
        diffuse: probe("diffuse_sky"),
        specular: probe("specular_sky"),
        read: read.clone(),
        bake_layout,
        output,
        sampler: device.create_sampler(&SamplerDescriptor {
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        }),
    });
    read
}

#[derive(PartialEq)]
struct Inputs {
    clock: Option<SkyClock>,
    origin: Vec3,
    sky: AshfoxAerialAgxSettings,
}

impl Inputs {
    fn zone(&self) -> u8 {
        let base = self.sky.sky_extra.x.clamp(90., 900.);
        // Same effective cover and shell as ashfoxCloudLayerState.
        let cover = self.sky.sky_mean.w.clamp(0., 1.);
        let top = base + 145. * (1. + cover + (0.88 - cover).max(0.) * self.sky.sky_zenith.w);
        u8::from(self.origin.y >= base) + u8::from(self.origin.y >= top)
    }

    fn sky_values_equal(a: &AshfoxAerialAgxSettings, b: &AshfoxAerialAgxSettings) -> bool {
        let (mut a, mut b) = (*a, *b);
        a.sky_extra.w = 0.;
        b.sky_extra.w = 0.;
        a == b
    }

    fn value_jump(a: &AshfoxAerialAgxSettings, b: &AshfoxAerialAgxSettings) -> bool {
        let (sun_a, sun_b) = (a.sky_sun_dir.truncate(), b.sky_sun_dir.truncate());
        let lum = |v: Vec4| 0.2126 * v.x + 0.7152 * v.y + 0.0722 * v.z;
        let (la, lb) = (lum(a.sky_mean).max(1e-5), lum(b.sky_mean).max(1e-5));
        let ratio = (la / lb).max(lb / la);
        !sun_a.is_finite()
            || !sun_b.is_finite()
            || !a.direct_normal.is_finite()
            || !a.sky_zenith.is_finite()
            || !a.sky_mean.is_finite()
            || !a.sky_haze.is_finite()
            || !a.sky_ground.is_finite()
            || !a.sky_extra.is_finite()
            || sun_a.dot(sun_b) < 0.95
            || ratio > 4.0
            || (a.sky_extra.z - b.sky_extra.z).abs() > 0.25
    }

    fn cut(&self, last: &Self) -> bool {
        let (a, b) = (&self.sky, &last.sky);
        let jump = match (&self.clock, &last.clock) {
            (Some(ca), Some(cb)) => {
                let dt = if ca.period > 0.
                    && ca.seconds >= 0.
                    && cb.seconds < ca.period
                    && ca.seconds < cb.seconds
                {
                    ca.seconds + ca.period - cb.seconds
                } else {
                    ca.seconds - cb.seconds
                };
                ca.key != cb.key
                    || ca.preset != cb.preset
                    || ca.timeline_hash != cb.timeline_hash
                    || ca.period != cb.period
                    || !ca.period.is_finite()
                    || ca.period < 0.
                    || !(0.0..=0.25).contains(&dt)
                    || (cb.held && !Self::sky_values_equal(a, b))
            }
            (ca, cb) => ca != cb,
        };
        jump || !self.origin.is_finite()
            || !last.origin.is_finite()
            || !(0.0..=0.25).contains(&(a.sky_extra.w - b.sky_extra.w))
            || self.origin.distance_squared(last.origin) > 64.
            || self.zone() != last.zone()
            || a.planet != b.planet
            || a.sky_extra.x != b.sky_extra.x
            || a.sky_mean.w != b.sky_mean.w
            || a.sky_haze.w != b.sky_haze.w
            || a.sky_ground.w != b.sky_ground.w
            || a.sky_zenith.w != b.sky_zenith.w
            || Self::value_jump(a, b)
    }
}

fn step_pages(
    previous: &mut u32,
    current: &mut u32,
    strip: &mut u32,
    cut: bool,
) -> (u32, u32, u32) {
    let next = (*current + 1) % 3;
    let start = if cut { 0 } else { *strip };
    let end = if cut { STRIPS } else { start + 1 };
    if end == STRIPS {
        *previous = if cut { next } else { *current };
        *current = next;
    }
    *strip = end % STRIPS;
    (next, start, end)
}

struct Map {
    views: Vec<Entity>,
    lit: Option<(TextureId, TextureId)>,
    last: Inputs,
    texture: TextureView,
    frozen: UniformBuffer<AerialUniform>,
    tile: UniformBuffer<Tile>,
    moment: UniformBuffer<Moment>,
    read: BindGroup,
    previous: u32,
    current: u32,
    strip: u32,
    pages: [AshfoxAerialAgxSettings; 3],
}

impl Map {
    fn new(inputs: Inputs, gpu: &Gpu) -> Self {
        let texture = gpu
            .device
            .create_texture(&TextureDescriptor {
                label: Some("ashfox_directional_sky"),
                size: Extent3d {
                    width: SIDE,
                    height: SIDE,
                    depth_or_array_layers: 3,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba16Float,
                usage: TextureUsages::TEXTURE_BINDING | TextureUsages::STORAGE_BINDING,
                view_formats: &[],
            })
            .create_view(&TextureViewDescriptor::default());
        let mut moment = UniformBuffer::<Moment>::default();
        moment.write_buffer(&gpu.device, &gpu.queue);
        let read = gpu.device.create_bind_group(
            "ashfox_sky_map",
            &gpu.cache.get_bind_group_layout(&gpu.pipelines.read),
            &BindGroupEntries::sequential((
                &gpu.pipelines.sampler,
                &texture,
                moment.binding().unwrap(),
            )),
        );
        Self {
            views: vec![],
            lit: None,
            pages: [inputs.sky; 3],
            texture,
            frozen: UniformBuffer::from(AerialUniform {
                sky: inputs.sky,
                water_extinction: Vec4::ZERO,
            }),
            last: inputs,
            tile: UniformBuffer::default(),
            moment,
            read,
            previous: 0,
            current: 0,
            strip: 0,
        }
    }

    // Freeze a whole round. Never touch either page being filtered. At strip 16,
    // the older page is released and the new pair begins at exactly the prior endpoint.
    fn bake(
        &mut self,
        cut: bool,
        gpu: &Gpu,
        pipeline: &ComputePipeline,
        encoder: &mut CommandEncoder,
    ) {
        self.lit = None;
        let (next, start, end) =
            step_pages(&mut self.previous, &mut self.current, &mut self.strip, cut);
        if start == 0 {
            self.pages[next as usize] = self.last.sky;
            self.frozen.set(AerialUniform {
                sky: self.last.sky,
                water_extinction: Vec4::ZERO,
            });
            self.frozen.write_buffer(&gpu.device, &gpu.queue);
            self.tile.get_mut().origin_unit = self.last.origin.extend(SKY_RADIANCE_UNIT);
        }
        let y = SIDE * start / STRIPS;
        let stop = SIDE * end / STRIPS;
        self.tile.get_mut().rows = UVec4::new(y, stop, next, 0);
        self.tile.write_buffer(&gpu.device, &gpu.queue);
        let group = gpu.device.create_bind_group(
            "ashfox_sky_bake",
            &gpu.cache.get_bind_group_layout(&gpu.pipelines.bake_layout),
            &BindGroupEntries::with_indices((
                (0, self.frozen.binding().unwrap()),
                (3, &self.texture),
                (4, self.tile.binding().unwrap()),
            )),
        );
        let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
            label: Some("ashfox_sky_bake"),
            ..Default::default()
        });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(SIDE.div_ceil(8), (stop - y).div_ceil(8), 1);
        let t = self.strip as f32 / STRIPS as f32;
        let a = &self.pages[self.previous as usize];
        let b = &self.pages[self.current as usize];
        let slice = self.previous as f32 + if self.previous == self.current { 0. } else { t };
        let disc = a.sky_table.len() - 1;
        self.moment.set(Moment {
            sun_slice: a
                .sky_sun_dir
                .lerp(b.sky_sun_dir, t)
                .truncate()
                .normalize_or_zero()
                .extend(slice),
            direct_normal: a.direct_normal.lerp(b.direct_normal, t),
            disc_terms: a.sky_table[disc].lerp(b.sky_table[disc], t),
            zenith: a.sky_zenith.lerp(b.sky_zenith, t),
            haze_unit: a
                .sky_haze
                .lerp(b.sky_haze, t)
                .truncate()
                .extend(SKY_RADIANCE_UNIT),
        });
        self.moment.write_buffer(&gpu.device, &gpu.queue);
    }
}

#[derive(Resource, Default)]
pub(super) struct SkyMaps {
    active: Vec<Map>,
    spare: Vec<Map>,
}

fn begin_frame(mut maps: ResMut<SkyMaps>) {
    let SkyMaps { active, spare } = &mut *maps;
    spare.clear();
    std::mem::swap(active, spare);
}

impl SkyMaps {
    pub(super) fn get(&self, entity: Entity) -> Option<&BindGroup> {
        self.active
            .iter()
            .find(|map| map.views.contains(&entity))
            .map(|m| &m.read)
    }

    fn update(
        &mut self,
        entity: Entity,
        inputs: Inputs,
        gpu: &Gpu,
        encoder: &mut CommandEncoder,
    ) -> Option<usize> {
        if let Some(i) = self.active.iter().position(|m| m.last == inputs) {
            self.active[i].views.push(entity);
            return Some(i);
        }
        let pipeline = gpu.cache.get_compute_pipeline(gpu.pipelines.bake)?;
        let mut map = if let Some(i) = self.spare.iter().position(|m| m.views.contains(&entity)) {
            let mut map = self.spare.swap_remove(i);
            if inputs != map.last {
                let cut = inputs.cut(&map.last);
                map.last = inputs;
                map.bake(cut, gpu, pipeline, encoder);
            }
            map
        } else {
            let mut map = Map::new(inputs, gpu);
            map.bake(true, gpu, pipeline, encoder);
            map
        };
        map.views.clear();
        map.views.push(entity);
        self.active.push(map);
        Some(self.active.len() - 1)
    }
}

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Gpu<'w> {
    device: Res<'w, RenderDevice>,
    queue: Res<'w, RenderQueue>,
    cache: Res<'w, PipelineCache>,
    pipelines: Res<'w, Pipelines>,
    images: Res<'w, RenderAssets<GpuImage>>,
}

type SkyView = (
    Entity,
    &'static ExtractedView,
    &'static AerialUniform,
    Option<&'static SkyClock>,
    Option<&'static SkyCubemaps>,
);

pub(super) fn publish(
    view: ViewQuery<SkyView>,
    mut maps: ResMut<SkyMaps>,
    gpu: Gpu,
    mut ctx: RenderContext,
) {
    let (entity, view, air, clock, probe) = view.into_inner();
    let inputs = Inputs {
        clock: clock.cloned(),
        origin: view.world_from_view.translation(),
        sky: air.sky,
    };
    let encoder = ctx.command_encoder();
    let Some(slot) = maps.update(entity, inputs, &gpu, encoder) else {
        return;
    };
    if let Some(probe) = probe {
        upload_sky_cubemaps(&gpu, encoder, &mut maps, slot, probe);
    }
}

// Both conversions must be ready before replacing any mip of the previous lighting.
fn upload_sky_cubemaps(
    gpu: &Gpu,
    encoder: &mut CommandEncoder,
    maps: &mut SkyMaps,
    slot: usize,
    probe: &SkyCubemaps,
) {
    let (Some(d), Some(s), Some(diffuse), Some(specular)) = (
        gpu.images.get(&probe.diffuse),
        gpu.images.get(&probe.specular),
        gpu.cache.get_compute_pipeline(gpu.pipelines.diffuse),
        gpu.cache.get_compute_pipeline(gpu.pipelines.specular),
    ) else {
        return;
    };
    // A paused view needs no conversion unless another origin has reused this pair.
    let pair = Some((d.texture.id(), s.texture.id()));
    if maps.active[slot].lit == pair {
        return;
    }
    for map in maps.active.iter_mut().chain(&mut maps.spare) {
        if map.lit == pair {
            map.lit = None;
        }
    }
    maps.active[slot].lit = pair;
    let read = &maps.active[slot].read;
    let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
        label: Some("ashfox_sky_probe"),
        ..Default::default()
    });
    for (image, pipeline) in [(d, diffuse), (s, specular)] {
        pass.set_pipeline(pipeline);
        pass.set_bind_group(1, read, &[]);
        for mip in 0..image.texture.mip_level_count() {
            let view = image.texture.create_view(&TextureViewDescriptor {
                dimension: Some(TextureViewDimension::D2Array),
                base_mip_level: mip,
                mip_level_count: Some(1),
                ..Default::default()
            });
            let group = gpu.device.create_bind_group(
                "ashfox_sky_probe",
                &gpu.cache.get_bind_group_layout(&gpu.pipelines.output),
                &BindGroupEntries::with_indices(((3, &view),)),
            );
            pass.set_bind_group(0, &group, &[]);
            let side = (image.texture.width() >> mip).div_ceil(8);
            pass.dispatch_workgroups(side, side, 6);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EnvironmentEnergySource, LookManifestSection, plan_world_time};

    #[test]
    fn sky_history_keeps_across_linear_keys_and_cuts_on_discontinuities() {
        let base = r##"{"atmosphere":{"planet":{"radiusKm":6360,"atmosphereRadiusKm":6420,"rayleighPerKm":[0.005802,0.013558,0.0331],"rayleighHeightKm":8,"mieScatteringPerKm":0.003996,"mieExtinctionPerKm":0.0044,"mieHeightKm":1.2,"ozoneAbsorptionPerKm":[0.00065,0.001881,8.5e-05],"ozonePeakKm":25,"ozoneHalfWidthKm":15,"sunRgb":[1.118,0.985,0.799],"skyRgb":[0.7333,1.0104,1.6819],"moonRgb":[0.76,0.84,1],"nightZenith":[0.015,0.024,0.052],"nightHorizon":[0.032,0.048,0.088],"moonElevationDeg":24,"twilightDeg":6,"stormAttenuation":0.9,"sunRadiusRad":0.004654211,"refractionRad":0.009948377},"preset":"clear_day","sunElevationDeg":52,"sunAzimuthDeg":210,"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"fogColor":"#d8e2ec","fogDensity":0.0024,"fogHeightFalloff":0.01,"clouds":{"altitude":220,"coverage":0.32,"density":1,"contrast":1},"valleyMist":{"altitude":20,"density":0.2},"weather":{"rain":0,"wetness":0,"puddleLevel":0,"rippleRate":0},"alpenglow":0.04,"mieHalo":0.36,"exposureEv":0.5,"grade":{"saturation":1.05},"blockLightRgb":[255,194,122],"nightEmissiveGain":1.0},"worldState":{"defaultStage":"k0","timeStages":[{"stage":"k0","sunElevationDeg":8,"fogDensity":0.004,"durationS":10,"interpolation":"linear","emission":0.2,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":1800,"moonLux":0,"skyCdM2":180,"ev100":9,"minEv100":4,"maxEv100":12},"sunAzimuthDeg":120,"fogColor":"#d8e2ec","skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"k1","sunElevationDeg":52,"durationS":10,"interpolation":"linear","emission":0,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":100000,"moonLux":0,"skyCdM2":3800,"ev100":14,"minEv100":8,"maxEv100":16},"sunAzimuthDeg":180,"fogColor":"#d8e2ec","fogDensity":0.0024,"skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"k2","sunElevationDeg":12,"durationS":10,"interpolation":"linear","emission":0.25,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":4200,"moonLux":0,"skyCdM2":360,"ev100":10,"minEv100":5,"maxEv100":13},"sunAzimuthDeg":240,"fogColor":"#d8e2ec","fogDensity":0.0024,"skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"k3","sunElevationDeg":-16,"fogDensity":0.005,"durationS":10,"interpolation":"linear","emission":1,"daylight":false,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":0,"moonLux":0.25,"skyCdM2":0.003,"ev100":0.5,"minEv100":-1,"maxEv100":6},"sunAzimuthDeg":300,"fogColor":"#d8e2ec","skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]}]}}"##;
        let sample = |sec: &LookManifestSection, id: &str, t: f64, origin: Vec3| {
            let p = plan_world_time(
                AssetKey::new(id).unwrap(),
                sec,
                Some("k0"),
                t,
                EnvironmentEnergySource::default(),
            )
            .unwrap();
            let s = &p.sky;
            let sky = AshfoxAerialAgxSettings {
                planet: s.planet.uniforms(),
                sky_sun_dir: Vec3::from_array(s.sun_dir).extend(s.mie_halo),
                direct_normal: Vec3::from_array(s.direct_normal).extend(0.),
                sky_mean: Vec3::from_array(s.diffuse_mean).extend(s.cloud_coverage),
                sky_extra: Vec4::new(s.cloud_altitude, 1.0, s.daylight, t as f32),
                ..Default::default()
            };
            Inputs {
                clock: Some(SkyClock {
                    key: p.source_key,
                    preset: p.preset,
                    timeline_hash: p.timeline_hash,
                    seconds: p.seconds,
                    period: p.period,
                    held: p.held,
                }),
                origin,
                sky,
            }
        };
        let linear = LookManifestSection::from_world_json(base.as_bytes()).unwrap();
        for fps in [30.0_f64, 60.0, 120.0] {
            let dt = 1.0 / fps;
            for b in [10.0_f64, 20.0, 30.0, 40.0] {
                let (mut prev, mut curr, mut strip) = (0, 0, 0);
                let mut last = sample(&linear, "w", b - 20.0 * dt, Vec3::ZERO);
                step_pages(&mut prev, &mut curr, &mut strip, true);
                for step in -19..=2 {
                    let next = sample(&linear, "w", b + f64::from(step) * dt, Vec3::ZERO);
                    let cut = next.cut(&last);
                    let (_, start, end) = step_pages(&mut prev, &mut curr, &mut strip, cut);
                    assert!(!cut && end - start == 1, "fps={fps} b={b} step={step}");
                    last = next;
                }
                assert_eq!(
                    last.sky.sky_sun_dir,
                    sample(&linear, "w", b + 2.0 * dt, Vec3::ZERO)
                        .sky
                        .sky_sun_dir
                );
            }
            let mut wrap = sample(&linear, "w", 0.0, Vec3::ZERO);
            wrap.sky.sky_extra.w = 40.0;
            assert!(!wrap.cut(&sample(&linear, "w", 40.0 - dt, Vec3::ZERO)));
        }
        let held =
            LookManifestSection::from_world_json(base.replacen("linear", "hold", 1).as_bytes())
                .unwrap();
        let other =
            LookManifestSection::from_world_json(base.replace("clear_day", "dusk_alt").as_bytes())
                .unwrap();
        let other_keys =
            LookManifestSection::from_world_json(base.replace("\"k1\"", "\"k1_alt\"").as_bytes())
                .unwrap();
        let reformatted =
            LookManifestSection::from_world_json(format!(" {base} ").as_bytes()).unwrap();
        let (a, dt) = (sample(&linear, "w", 10.0, Vec3::ZERO), 1.0 / 60.0);
        let mut nan = sample(&linear, "w", 10.0 + dt, Vec3::ZERO);
        nan.clock.as_mut().unwrap().seconds = f64::NAN;
        assert!(!sample(&reformatted, "w", 10.0 + dt, Vec3::ZERO).cut(&a));
        assert!(!sample(&held, "w", 9.9, Vec3::ZERO).cut(&sample(
            &held,
            "w",
            9.9 - dt,
            Vec3::ZERO
        )));
        for case in [
            sample(&linear, "w", 15.0, Vec3::ZERO),
            sample(&linear, "w", 9.5, Vec3::ZERO),
            sample(&linear, "w", 10.0 + dt, Vec3::X * 20.0),
            sample(&linear, "w2", 10.0 + dt, Vec3::ZERO),
            sample(&other, "w", 10.0 + dt, Vec3::ZERO),
            sample(&other_keys, "w", 10.0 + dt, Vec3::ZERO),
            nan,
        ] {
            assert!(case.cut(&a));
        }
        assert!(sample(&held, "w", 10.0, Vec3::ZERO).cut(&sample(
            &held,
            "w",
            10.0 - dt,
            Vec3::ZERO
        )));
    }
}
