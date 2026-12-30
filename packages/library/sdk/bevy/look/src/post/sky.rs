//! One octahedron per distinct sky and observer. Core3d records each view in order,
//! so even different origins sharing a look can light their own draw through the same handles.

use super::{AerialUniform, AshfoxAerialAgxSettings};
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
    pub stage: String,
    pub seconds: f64,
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

    fn cut(&self, last: &Self) -> bool {
        let jump = match (&self.clock, &last.clock) {
            (Some(a), Some(b)) => {
                a.stage != b.stage || !(0.0..=0.25).contains(&(a.seconds - b.seconds))
            }
            (a, b) => a != b,
        };
        let (a, b) = (&self.sky, &last.sky);
        jump || !(0.0..=0.25).contains(&(a.sky_extra.w - b.sky_extra.w))
            || self.origin.distance_squared(last.origin) > 64.
            || self.zone() != last.zone()
            || a.planet != b.planet
            || a.sky_extra.x != b.sky_extra.x
            || a.sky_mean.w != b.sky_mean.w
            || a.sky_haze.w != b.sky_haze.w
            || a.sky_ground.w != b.sky_ground.w
            || a.sky_zenith.w != b.sky_zenith.w
    }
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
        let next = (self.current + 1) % 3;
        let start = if cut { 0 } else { self.strip };
        let end = if cut { STRIPS } else { start + 1 };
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
        if end == STRIPS {
            self.previous = if cut { next } else { self.current };
            self.current = next;
        }
        self.strip = end % STRIPS;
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
