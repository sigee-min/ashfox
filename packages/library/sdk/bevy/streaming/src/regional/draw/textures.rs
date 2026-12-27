//! The KTX2 files of a world: an array file is checked against its record before the GPU sees it,
//! and all are sampled as blocks are, repeated and nearest when magnified.

use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalIndex, RegionalTextureArray, RegionalTileRecord};
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use bevy::asset::{Assets, Handle, RenderAssetUsages};
use bevy::image::{
    CompressedImageFormats, Image, ImageAddressMode, ImageFilterMode, ImageSampler,
    ImageSamplerDescriptor, ktx2_buffer_to_image,
};
use bevy::math::UVec4;
use bevy::render::render_resource::{TextureViewDescriptor, TextureViewDimension};

use std::sync::{Arc, Weak};

use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef, RegionalHeader};
use bevy::render::{
    render_resource::{Extent3d, TexelCopyBufferLayout},
    renderer::RenderQueue,
    texture::GpuImage,
};
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU8, Ordering};

/// The same digest can have a different interpretation in a colour and a scalar slot.
pub(super) async fn image(
    source: &RegionalSource,
    file: &RegionalFileRef,
    srgb: bool,
    check: Option<(Arc<RegionalIndex>, usize, usize, u32)>,
) -> Result<Arc<Image>, String> {
    let supported = source.formats;
    let px = check.as_ref().map(|(_, _, _, px)| *px);
    let bytes = source.file(file).await?;
    let id = format!("{}:{srgb}:{px:?}", file.sha256);
    let size = px.map_or(file.bytes, |n| u64::from(n) * u64::from(n) * 2);
    source
        .acquire(id, size, async move {
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    if let Some((index, page, channel, side)) = check {
                        let h = &index.header;
                        let slots = match page {
                            0 => h.arrays.terrain.slots(),
                            1 => h.arrays.archetype.as_ref().unwrap().slots(),
                            _ => {
                                let p = &h.prop_pages[page - 2];
                                [&p.base, &p.mr, &p.normal]
                            }
                        };
                        slots[channel]
                            .check_layer(&bytes, side)
                            .map_err(|e| e.to_string())?;
                    }
                    decode(&bytes, srgb, supported)
                })
                .await
        })
        .await
}

struct Channel {
    handle: Handle<Image>,
    format: Option<bevy::render::render_resource::TextureFormat>,
    depth: u32,
}

type Layer = (usize, u32);

pub(super) fn uploaded(left: &Arc<AtomicU8>) -> bool {
    left.load(Ordering::Acquire) == 0
}

struct Request {
    page: usize,
    slot: usize,
    layer: u32,
    file: RegionalFileRef,
    px: u32,
}

type LayerRead = Task<Result<Arc<Image>, String>>;

#[derive(Default)]
pub(super) struct Layers {
    slots: Vec<Channel>,
    // Each channel stays outstanding from request through its last mip write.
    requested: HashMap<Layer, Arc<AtomicU8>>,
    needed: HashSet<Layer>,
    queued: Vec<Request>,
    reading: Vec<(Request, LayerRead)>,
}
impl Layers {
    pub fn reserve(&mut self, images: &Assets<Image>, depth: usize) -> [Handle<Image>; 3] {
        std::array::from_fn(|_| {
            let handle = images.reserve_handle();
            self.slots.push(Channel {
                handle: handle.clone(),
                format: None,
                depth: depth as u32,
            });
            handle
        })
    }

    pub fn terrain(&self, tile: &RegionalTileRecord) -> Vec<Arc<AtomicU8>> {
        tile.terrain_layers
            .iter()
            .map(|&i| self.requested[&(0, i.into())].clone())
            .collect()
    }

    pub fn need(&mut self, h: &RegionalHeader, page: usize, layer: u32) -> Result<bool, String> {
        self.needed.insert((page, layer));
        if let Some(left) = self.requested.get(&(page, layer)) {
            return Ok(uploaded(left));
        }
        let (px, channels) = match page {
            0 => (h.arrays.terrain.tile_px, h.arrays.terrain.slots()),
            1 => {
                let array = h.arrays.archetype.as_ref().ok_or("missing model array")?;
                (array.tile_px, array.slots())
            }
            _ => {
                let p = h.prop_pages.get(page - 2).ok_or("missing prop array")?;
                (p.tile_px, [&p.base, &p.mr, &p.normal])
            }
        };
        let base = if page >= 2 && h.arrays.archetype.is_none() {
            page - 1
        } else {
            page
        };
        self.requested
            .insert((page, layer), Arc::new(AtomicU8::new(channels.len() as u8)));
        for (i, c) in channels.into_iter().enumerate() {
            let file = c
                .files
                .get(layer as usize)
                .ok_or("missing texture layer")?
                .clone();
            self.queued.push(Request {
                page,
                slot: base * 3 + i,
                layer,
                file,
                px,
            });
        }
        Ok(false)
    }
    pub fn model(
        &mut self,
        h: &RegionalHeader,
        a: &RegionalArchetype,
        role: &str,
    ) -> Result<bool, String> {
        let mut ready = true;
        if let Some(f) = a.files.iter().find(|f| f.role == role) {
            for &layer in &f.layers {
                ready &= self.need(h, 1, u32::from(layer))?;
            }
        }
        if role == "exterior.glb"
            && let Some(batch) = &a.batch
        {
            for surface in &batch.surfaces {
                ready &= self.need(h, 2 + surface.page, surface.layer)?;
            }
        }
        Ok(ready)
    }

    pub fn poll(
        &mut self,
        source: &RegionalSource,
        images: &mut Assets<Image>,
        index: &Arc<RegionalIndex>,
        changes: &super::pool::Changes,
        stream: &mut crate::regional::stream::RegionalStream,
    ) -> Result<(), String> {
        // A layer already in the array costs nothing extra to keep. Cancel any
        // unfinished reads and writes once the last referencing tile or room leaves.
        self.requested
            .retain(|key, left| self.needed.contains(key) || uploaded(left));
        self.reading
            .retain(|(r, _)| self.needed.contains(&(r.page, r.layer)));
        self.needed.clear();
        let mut i = 0;
        while i < self.reading.len() {
            let Some(result) = block_on(poll_once(&mut self.reading[i].1)) else {
                i += 1;
                continue;
            };
            let (req, _) = self.reading.swap_remove(i);
            let data = result.map_err(|why| format!("{}: {why}", req.file.path))?;
            let slot = &mut self.slots[req.slot];
            let format = data.texture_descriptor.format;
            if let Some(old) = slot.format {
                if old != format {
                    return Err("inconsistent array formats".into());
                }
            } else {
                let held = data.data.as_ref().ok_or("missing layer data")?.len() as u64
                    * u64::from(slot.depth);
                stream.reserve_array(held)?;

                let mut array = Image {
                    data: None,
                    texture_descriptor: data.texture_descriptor.clone(),
                    sampler: data.sampler.clone(),
                    asset_usage: RenderAssetUsages::RENDER_WORLD,
                    ..Default::default()
                };
                array.texture_descriptor.size.depth_or_array_layers = slot.depth;
                array.texture_view_descriptor = Some(TextureViewDescriptor {
                    dimension: Some(TextureViewDimension::D2Array),
                    ..Default::default()
                });
                images
                    .insert(slot.handle.id(), array)
                    .map_err(|e| e.to_string())?;
                slot.format = Some(format);
            }
            changes.layer(Transfer {
                handle: slot.handle.clone(),
                data,
                layer: req.layer,
                level: 0,
                row: 0,
                offset: 0,
                left: Arc::downgrade(&self.requested[&(req.page, req.layer)]),
            });
        }
        for req in self.queued.drain(..) {
            let source = source.clone();
            let file = req.file.clone();
            let srgb = req.slot.is_multiple_of(3);
            let check = (index.clone(), req.page, req.slot % 3, req.px);
            let job = IoTaskPool::get()
                .spawn(async move { image(&source, &file, srgb, Some(check)).await });
            self.reading.push((req, job));
        }
        Ok(())
    }

    pub fn complete(&self) -> bool {
        self.requested.values().all(uploaded)
    }
}

pub(super) struct Transfer {
    pub handle: Handle<Image>,
    data: Arc<Image>,
    layer: u32,
    level: u32,
    row: u32,
    offset: usize,
    left: Weak<AtomicU8>,
}
impl Transfer {
    pub fn write(
        &mut self,
        queue: &RenderQueue,
        gpu: Option<&GpuImage>,
        until: std::time::Instant,
    ) -> bool {
        let Some(left) = self.left.upgrade() else {
            return true;
        };
        let Some(gpu) = gpu else {
            return false;
        };
        let desc = &self.data.texture_descriptor;
        let (bw, bh) = desc.format.block_dimensions();
        let block = desc.format.block_copy_size(None).unwrap();
        let data = self.data.data.as_ref().unwrap();
        while self.level < desc.mip_level_count {
            if std::time::Instant::now() >= until {
                return false;
            }
            let size = desc.mip_level_size(self.level).unwrap();
            let width = size.width.div_ceil(bw) * bw;
            let height = size.height.div_ceil(bh) * bh;
            let pitch = width / bw * block;
            let rows = (height / bh - self.row).min((super::pool::SLICE as u32 / pitch).max(1));
            let end = self.offset + (pitch * rows) as usize;
            let mut dst = gpu.texture.as_image_copy();
            dst.origin.z = self.layer;
            dst.origin.y = self.row * bh;
            dst.mip_level = self.level;
            queue.write_texture(
                dst,
                &data[self.offset..end],
                TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(pitch),
                    rows_per_image: None,
                },
                Extent3d {
                    width,
                    height: rows * bh,
                    depth_or_array_layers: 1,
                },
            );
            self.row += rows;
            if self.row * bh == height {
                self.level += 1;
                self.row = 0;
            }
            self.offset = end;
        }
        left.fetch_sub(1, Ordering::Release);
        true
    }
}
/// A KTX2 file as a texture; only colour is sRGB.
pub(crate) fn decode(
    bytes: &[u8],
    srgb: bool,
    supported: CompressedImageFormats,
) -> Result<Image, String> {
    let mut image = ktx2_buffer_to_image(bytes, supported, srgb).map_err(|e| e.to_string())?;
    // A nearest filter rules anisotropy out.
    image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::Repeat,
        address_mode_v: ImageAddressMode::Repeat,
        mag_filter: ImageFilterMode::Nearest,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        ..Default::default()
    });
    image.asset_usage = RenderAssetUsages::RENDER_WORLD;
    Ok(image)
}

/// What the models of a world are told of their array.
pub(crate) fn layer_arrays(
    array: &RegionalTextureArray,
    [base, mr, normal]: [Handle<Image>; 3],
) -> AshfoxLayerArrays {
    let mut dry = [UVec4::ZERO; 2];
    for (at, _) in array.layers.iter().enumerate().filter(|(_, l)| !l.wet) {
        dry[at / 128][at / 32 % 4] |= 1 << (at % 32);
    }
    AshfoxLayerArrays {
        base,
        mr,
        normal,
        uv_scale: array.uv_scale,
        glow_from: array.glow_from.unwrap_or_default(),
        dry,
    }
}
