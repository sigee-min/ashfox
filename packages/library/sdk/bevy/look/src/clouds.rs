//! Owner of the cloud noise field of the Bevy look (`clouds.wgsl`): the texture the kernel's two
//! noises are read from, and the pass that bakes it from the kernel's `ashfoxCloudField`.
//!
//! Guarantees: baked once per render device, on the GPU, ahead of the sky pass of the first frame
//! that has the bake pipeline; until then the sky is without cloud. The buffer of the bake is not
//! kept.

use bevy::asset::Handle;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Res, ResMut};
use bevy::render::render_resource::binding_types::{sampler, storage_buffer_sized, texture_3d};
use bevy::render::render_resource::{
    AddressMode, BindGroupEntry, BindGroupLayoutDescriptor, BindGroupLayoutEntry, BindingResource,
    BufferDescriptor, BufferUsages, CachedComputePipelineId, ComputePassDescriptor,
    ComputePipelineDescriptor, Extent3d, FilterMode, PipelineCache, Sampler, SamplerBindingType,
    SamplerDescriptor, ShaderStages, TexelCopyBufferInfo, TexelCopyBufferLayout, Texture,
    TextureDescriptor, TextureDimension, TextureFormat, TextureSampleType, TextureUsages,
    TextureView, TextureViewDescriptor,
};
use bevy::render::renderer::{RenderContext, RenderDevice};
use bevy::shader::Shader;

/// Texels along a side of the field, two bytes each, as the kernel's thresholds were measured.
const SIDE: u32 = 128;
const SIZE: Extent3d = Extent3d {
    width: SIDE,
    height: SIDE,
    depth_or_array_layers: SIDE,
};
const BAKE: &str = "ashfox_cloud_bake";

#[derive(Resource)]
pub(crate) struct CloudField {
    view: TextureView,
    sampler: Sampler,
    /// The texture until it is baked, and the pass that bakes it.
    unbaked: Option<(Texture, CachedComputePipelineId)>,
}

impl CloudField {
    pub(crate) fn new(
        shader: &Handle<Shader>,
        device: &RenderDevice,
        cache: &PipelineCache,
    ) -> Self {
        let texture = device.create_texture(&TextureDescriptor {
            label: Some("ashfox_cloud_field"),
            size: SIZE,
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D3,
            format: TextureFormat::Rg8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let sampler = device.create_sampler(&SamplerDescriptor {
            label: Some("ashfox_cloud_field"),
            address_mode_u: AddressMode::Repeat,
            address_mode_v: AddressMode::Repeat,
            address_mode_w: AddressMode::Repeat,
            mag_filter: FilterMode::Linear,
            min_filter: FilterMode::Linear,
            ..Default::default()
        });
        let bake = cache.queue_compute_pipeline(ComputePipelineDescriptor {
            label: Some(BAKE.into()),
            layout: vec![bake_layout()],
            shader: shader.clone(),
            entry_point: Some(BAKE.into()),
            ..Default::default()
        });
        Self {
            view: texture.create_view(&TextureViewDescriptor::default()),
            sampler,
            unbaked: Some((texture, bake)),
        }
    }

    /// What a fragment pass that reads the field adds to its layout.
    pub(crate) fn layout_entries() -> [BindGroupLayoutEntry; 2] {
        [
            field_entry().build(22, ShaderStages::FRAGMENT),
            sampler(SamplerBindingType::Filtering).build(23, ShaderStages::FRAGMENT),
        ]
    }

    /// The entries at those bindings.
    pub(crate) fn entries(&self) -> [BindGroupEntry<'_>; 2] {
        [
            BindGroupEntry {
                binding: 22,
                resource: BindingResource::TextureView(&self.view),
            },
            BindGroupEntry {
                binding: 23,
                resource: BindingResource::Sampler(&self.sampler),
            },
        ]
    }
}

fn field_entry() -> bevy::render::render_resource::BindGroupLayoutEntryBuilder {
    texture_3d(TextureSampleType::Float { filterable: true })
}

fn bake_layout() -> BindGroupLayoutDescriptor {
    let entries = [
        field_entry().build(22, ShaderStages::COMPUTE),
        storage_buffer_sized(false, None).build(24, ShaderStages::COMPUTE),
    ];
    BindGroupLayoutDescriptor::new(BAKE, &entries)
}

/// Bakes the field, once: a pass writes the texels to a buffer, which is copied into the texture.
pub(crate) fn bake_cloud_field(
    field: Option<ResMut<CloudField>>,
    cache: Res<PipelineCache>,
    device: Res<RenderDevice>,
    mut ctx: RenderContext,
) {
    let Some(mut field) = field else {
        return;
    };
    let Some((texture, id)) = &field.unbaked else {
        return;
    };
    let Some(pipeline) = cache.get_compute_pipeline(*id) else {
        return;
    };
    // Two texels to a word.
    let words = SIDE * SIDE * SIDE / 2;
    let texels = device.create_buffer(&BufferDescriptor {
        label: Some("ashfox_cloud_field"),
        size: u64::from(words) * 4,
        usage: BufferUsages::STORAGE | BufferUsages::COPY_SRC,
        mapped_at_creation: false,
    });
    let entries = [
        BindGroupEntry {
            binding: 22,
            resource: BindingResource::TextureView(&field.view),
        },
        BindGroupEntry {
            binding: 24,
            resource: texels.as_entire_binding(),
        },
    ];
    let layout = cache.get_bind_group_layout(&bake_layout());
    let group = device.create_bind_group(BAKE, &layout, &entries);
    let encoder = ctx.command_encoder();
    let mut pass = encoder.begin_compute_pass(&ComputePassDescriptor {
        label: Some(BAKE),
        timestamp_writes: None,
    });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &group, &[]);
    pass.dispatch_workgroups(words / 64, 1, 1);
    drop(pass);
    encoder.copy_buffer_to_texture(
        TexelCopyBufferInfo {
            buffer: &texels,
            layout: TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(SIDE * 2),
                rows_per_image: Some(SIDE),
            },
        },
        texture.as_image_copy(),
        SIZE,
    );
    field.unbaked = None;
}
