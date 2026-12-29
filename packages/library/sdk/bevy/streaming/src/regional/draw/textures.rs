//! The KTX2 files of a world: an array file is checked against its record before the GPU sees it,
//! and all are sampled as blocks are, repeated and nearest when magnified.

use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalIndex, RegionalTextureArray, RegionalTileRecord};
use ashfox_bevy_look::layers::{AshfoxLayerArrays, LayerMap};
use bevy::asset::{Assets, Handle, RenderAssetUsages};
use bevy::image::{
    CompressedImageFormats, Image, ImageAddressMode, ImageFilterMode, ImageSampler,
    ImageSamplerDescriptor, ktx2_buffer_to_image,
};
use bevy::render::render_resource::{TextureViewDescriptor, TextureViewDimension};

use std::sync::{Arc, Weak};

use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef};
use bevy::render::{
    render_resource::{Extent3d, TexelCopyBufferLayout},
    renderer::RenderQueue,
    texture::GpuImage,
};
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};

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
        .map_err(Into::into)
}

type Layer = (usize, u32);
type Handles = [Handle<Image>; 3];
type LayerRead = Task<Result<Arc<Image>, String>>;

pub(super) fn uploaded(left: &Arc<AtomicU8>) -> bool {
    left.load(Ordering::Acquire) == 0
}

pub(super) struct Binding {
    pub handles: Handles,
    pub physical: LayerMap,
}

impl Binding {
    pub fn bind(&self, arrays: &mut AshfoxLayerArrays) {
        [arrays.base, arrays.mr, arrays.normal] = self.handles.clone();
        arrays.physical = self.physical;
    }
}

struct Allocation {
    binding: Binding,
    layers: BTreeSet<u32>,
    bytes: u64,
}
impl Allocation {
    fn new(images: &Assets<Image>, layers: BTreeSet<u32>) -> Self {
        let mut physical = LayerMap::default();
        for (slice, &logical) in layers.iter().enumerate() {
            physical.rows[logical as usize / 4][logical as usize % 4] = slice as u32;
        }
        Self {
            binding: Binding {
                handles: std::array::from_fn(|_| images.reserve_handle()),
                physical,
            },
            layers,
            bytes: 0,
        }
    }
}

struct Page {
    descriptors: [Option<(Image, u64)>; 3],
    live: Allocation,
    wanted: BTreeSet<u32>,
    pending: Option<Allocation>,
    writes: Vec<Arc<AtomicU8>>,
    retired: Option<(Allocation, Arc<AtomicBool>)>,
}

#[derive(Default)]
pub(super) struct Layers {
    pages: HashMap<usize, Page>,
    eye: Option<bevy::math::DVec3>,
    requested: HashMap<Layer, Arc<AtomicU8>>,
    reading: HashMap<Layer, Vec<(usize, LayerRead)>>,
    decoded: HashMap<Layer, Vec<(usize, Arc<Image>)>>,
    uploads: Arc<AtomicU64>,
    uploaded: u64,
    staging: Arc<AtomicU64>,
    pub blocked: Option<String>,
}

impl Layers {
    pub fn reserve(&mut self, images: &Assets<Image>, page: usize) -> Handles {
        let live = Allocation::new(images, BTreeSet::new());
        let handles = live.binding.handles.clone();
        self.pages.insert(
            page,
            Page {
                descriptors: Default::default(),
                live,
                pending: None,
                writes: Vec::new(),
                retired: None,
                wanted: BTreeSet::new(),
            },
        );
        handles
    }

    pub fn terrain(&self, tile: &RegionalTileRecord) -> Vec<Arc<AtomicU8>> {
        tile.terrain_layers
            .iter()
            .map(|&i| self.requested[&(0, i.into())].clone())
            .collect()
    }

    pub fn need(&mut self, page: usize, layer: u32) -> Result<bool, String> {
        let p = self.pages.get_mut(&page).ok_or("missing texture page")?;
        if layer >= 255 {
            return Err("invalid logical texture layer".into());
        }
        p.wanted.insert(layer);
        let ready = p.live.layers.contains(&layer);
        self.requested
            .entry((page, layer))
            .or_insert_with(|| Arc::new(AtomicU8::new(u8::from(!ready))));
        Ok(ready)
    }

    pub fn model(&mut self, a: &RegionalArchetype) -> Result<bool, String> {
        let mut ready = true;
        if let Some(list) = &a.fragments {
            for &layer in &list.distant[0].layers {
                ready &= self.need(1, u32::from(layer))?;
            }
        } else if let Some(f) = a.files.iter().find(|f| f.role == "exterior.glb") {
            for &layer in &f.layers {
                ready &= self.need(1, u32::from(layer))?;
            }
        }
        if let Some(batch) = &a.batch {
            for surface in &batch.surfaces {
                ready &= self.need(2 + surface.page, surface.layer)?;
            }
        }
        Ok(ready)
    }

    fn read(&mut self, source: &RegionalSource, index: &Arc<RegionalIndex>) -> Result<(), String> {
        let wanted = |&(page, layer): &Layer| self.pages[&page].wanted.contains(&layer);
        self.requested.retain(|k, _| wanted(k));
        self.reading.retain(|k, _| wanted(k));
        self.decoded.retain(|k, _| wanted(k));
        let h = &index.header;
        for &(page, layer) in self.requested.keys() {
            let p = &self.pages[&page];
            if p.live.layers.contains(&layer)
                || p.pending
                    .as_ref()
                    .is_some_and(|a| a.layers.contains(&layer))
                || self.decoded.contains_key(&(page, layer))
                || self.reading.contains_key(&(page, layer))
            {
                continue;
            }
            let (px, channels) = match page {
                0 => (h.arrays.terrain.tile_px, h.arrays.terrain.slots()),
                1 => {
                    let a = h.arrays.archetype.as_ref().ok_or("missing model array")?;
                    (a.tile_px, a.slots())
                }
                _ => {
                    let p = &h.prop_pages[page - 2];
                    (p.tile_px, [&p.base, &p.mr, &p.normal])
                }
            };
            let mut jobs = Vec::new();
            for (i, c) in channels.into_iter().enumerate() {
                let file = c
                    .files
                    .get(layer as usize)
                    .ok_or("missing texture layer")?
                    .clone();
                let source = source.clone();
                let check = (index.clone(), page, i, px);
                jobs.push((
                    i,
                    IoTaskPool::get().spawn(async move {
                        image(&source, &file, i == 0, Some(check))
                            .await
                            .map_err(|e| format!("{}: {e}", file.path))
                    }),
                ));
            }
            self.reading.insert((page, layer), jobs);
        }
        for (&key, jobs) in &mut self.reading {
            let mut i = 0;
            while i < jobs.len() {
                if let Some(result) = block_on(poll_once(&mut jobs[i].1)) {
                    let (channel, _) = jobs.swap_remove(i);
                    self.decoded
                        .entry(key)
                        .or_default()
                        .push((channel, result?));
                } else {
                    i += 1;
                }
            }
        }
        self.reading.retain(|_, v| !v.is_empty());
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn poll(
        &mut self,
        source: &RegionalSource,
        images: &mut Assets<Image>,
        index: &Arc<RegionalIndex>,
        changes: &super::ready::Changes,
        stream: &mut crate::regional::stream::RegionalStream,
        eye: bevy::math::DVec3,
        swapping: bool,
        limit: u32,
        mut publish: impl FnMut(&Handle<Image>, &Binding),
    ) -> Result<(), String> {
        // The spawn deadline measures stalls, including paced texture transfers.
        let transferred = self.uploads.load(Ordering::Relaxed);
        stream.progressed |= transferred != self.uploaded;
        self.uploaded = transferred;
        let moving = self.eye.replace(eye).is_some_and(|last| last != eye);
        self.blocked = None;
        self.read(source, index)?;
        for (&page, p) in &mut self.pages {
            let wanted = std::mem::take(&mut p.wanted);
            if let Some((old, done)) = &p.retired {
                if !done.load(Ordering::Acquire) {
                    continue;
                }
                stream.free(old.bytes);
                p.retired = None;
            }
            if let Some(next) = p.pending.take() {
                if !p.writes.iter().all(uploaded) {
                    p.pending = Some(next);
                    continue;
                }
                p.writes.clear();
                // Never remove a slice which became live again while the upload was in flight.
                if p.live
                    .layers
                    .intersection(&wanted)
                    .all(|id| next.layers.contains(id))
                {
                    publish(&p.live.binding.handles[0], &next.binding);
                    let old = std::mem::replace(&mut p.live, next);
                    for &id in &p.live.layers {
                        if let Some(flag) = self.requested.get(&(page, id)) {
                            flag.store(0, Ordering::Release);
                        }
                    }
                    if old.bytes > 0 {
                        p.retired = Some((old, changes.retire()));
                    }
                } else {
                    p.retired = Some((next, changes.retire()));
                }
                continue;
            }
            // A pending cover needs its layers before the stream can cancel stale reads.
            // Coalesce the initial cover before allocating. During travel, avoid
            // a shrink and reupload within the stream’s existing travel margin.
            if wanted == p.live.layers
                || (p.live.layers.is_empty() && !swapping && stream.filling_cover())
                || (moving
                    && stream.can_keep_slices(p.live.layers.len(), wanted.len())
                    && wanted.is_subset(&p.live.layers))
                || wanted
                    .iter()
                    .any(|&id| self.reading.contains_key(&(page, id)))
            {
                continue;
            }
            if wanted.len() > limit as usize {
                self.blocked = Some(format!(
                    "Regional texture array needs {} layers, device allows {limit}",
                    wanted.len()
                ));
                continue;
            }
            let mut next = Allocation::new(images, wanted);
            let depth = next.layers.len() as u32;
            let mut channels = p.descriptors.clone();
            for &id in next.layers.difference(&p.live.layers) {
                for (channel, data) in &self.decoded[&(page, id)] {
                    let desc = &data.texture_descriptor;
                    let size = data.data.as_ref().ok_or("missing layer data")?.len() as u64;
                    if let Some((old, bytes)) = &channels[*channel] {
                        if old.texture_descriptor.format != desc.format || size != *bytes {
                            return Err("inconsistent array formats".into());
                        }
                    } else {
                        let mut array = Image {
                            data: None,
                            texture_descriptor: desc.clone(),
                            sampler: data.sampler.clone(),
                            asset_usage: RenderAssetUsages::RENDER_WORLD,
                            ..Default::default()
                        };
                        array.texture_descriptor.usage |=
                            bevy::render::render_resource::TextureUsages::COPY_SRC;
                        array.texture_view_descriptor = Some(TextureViewDescriptor {
                            dimension: Some(TextureViewDimension::D2Array),
                            ..Default::default()
                        });
                        channels[*channel] = Some((array, size));
                    }
                }
            }
            next.bytes = channels
                .iter()
                .flatten()
                .map(|(_, len)| len * u64::from(depth))
                .sum();
            if let Err(why) = stream.reserve_array(next.bytes) {
                self.blocked = Some(why);
                continue;
            }
            p.descriptors = channels;
            if depth > 0 {
                for (i, channel) in p.descriptors.iter().enumerate() {
                    let mut array = channel.as_ref().unwrap().0.clone();
                    array.texture_descriptor.size.depth_or_array_layers = depth;
                    images
                        .insert(next.binding.handles[i].id(), array)
                        .map_err(|e| e.to_string())?;
                }
            }
            for (slice, &id) in next.layers.iter().enumerate() {
                let left = Arc::new(AtomicU8::new(3));
                if p.live.layers.contains(&id) {
                    let old = p.live.binding.physical.rows[id as usize / 4][id as usize % 4];
                    for i in 0..3 {
                        changes.copy(
                            p.live.binding.handles[i].clone(),
                            old,
                            next.binding.handles[i].clone(),
                            slice as u32,
                            Arc::downgrade(&left),
                        );
                    }
                } else {
                    for (channel, data) in self.decoded.remove(&(page, id)).unwrap() {
                        self.staging
                            .fetch_add(data.data.as_ref().unwrap().len() as u64, Ordering::Relaxed);
                        changes.layer(Transfer {
                            staging: self.staging.clone(),
                            handle: next.binding.handles[channel].clone(),
                            data,
                            layer: slice as u32,
                            level: 0,
                            row: 0,
                            offset: 0,
                            left: Arc::downgrade(&left),
                            uploads: self.uploads.clone(),
                        });
                    }
                }
                p.writes.push(left);
            }
            p.pending = Some(next);
        }
        Ok(())
    }

    pub fn close(self, commands: &mut bevy::prelude::Commands) {
        // Submitted work can outlive the last root, even on cancellation.
        let handles: Vec<_> = self
            .pages
            .into_values()
            .flat_map(|p| {
                [Some(p.live), p.pending, p.retired.map(|(a, _)| a)]
                    .into_iter()
                    .flatten()
                    .filter(|a| a.bytes > 0)
                    .map(|a| a.binding.handles)
            })
            .collect();
        if !handles.is_empty() {
            commands.queue(move |world: &mut bevy::prelude::World| {
                if let Some(queue) = world.get_resource::<RenderQueue>() {
                    queue.on_submitted_work_done(move || drop(handles));
                }
            });
        }
    }

    pub fn stats(&self, stats: &mut crate::regional::stream::RegionalStreamStats) {
        stats.array_bytes = self
            .pages
            .values()
            .map(|p| {
                p.live.bytes
                    + p.pending.as_ref().map_or(0, |a| a.bytes)
                    + p.retired.as_ref().map_or(0, |a| a.0.bytes)
            })
            .sum();
        stats.array_upload_bytes = self.uploads.load(Ordering::Relaxed);
        stats.staging_bytes += self.staging.load(Ordering::Relaxed);
        stats.staging_bytes += self
            .decoded
            .values()
            .flatten()
            .filter_map(|(_, i)| i.data.as_ref())
            .map(|v| v.len() as u64)
            .sum::<u64>();
        if let Some(why) = &self.blocked {
            stats.budget_blocked = true;
            stats.ready_for_view = false;
            stats.prepared = false;
            stats.settled = false;
            stats.last_error = Some(why.clone());
        }
    }
    pub fn complete(&self) -> bool {
        self.pages
            .values()
            .all(|p| p.pending.is_none() && p.retired.is_none())
            && self.requested.values().all(uploaded)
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
    staging: Arc<AtomicU64>,
    uploads: Arc<AtomicU64>,
}
impl Drop for Transfer {
    fn drop(&mut self) {
        self.staging.fetch_sub(
            self.data.data.as_ref().unwrap().len() as u64,
            Ordering::Relaxed,
        );
    }
}
impl Transfer {
    pub fn write(
        &mut self,
        queue: &RenderQueue,
        gpu: Option<&GpuImage>,
        exhausted: impl Fn() -> bool,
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
            if exhausted() {
                return false;
            }
            let size = desc.mip_level_size(self.level).unwrap();
            let width = size.width.div_ceil(bw) * bw;
            let height = size.height.div_ceil(bh) * bh;
            let pitch = width / bw * block;
            let rows = (height / bh - self.row).min((super::ready::SLICE as u32 / pitch).max(1));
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
            self.uploads
                .fetch_add((end - self.offset) as u64, Ordering::Relaxed);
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
    // Keep albedo and cutouts crisp while interpolating relief and reflections.
    image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::Repeat,
        address_mode_v: ImageAddressMode::Repeat,
        mag_filter: if srgb {
            ImageFilterMode::Nearest
        } else {
            ImageFilterMode::Linear
        },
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
    AshfoxLayerArrays {
        base,
        mr,
        normal,
        uv_scale: array.uv_scale,
        glow_from: array.glow_from.unwrap_or_default(),
        physical: Default::default(),
        surfaces: array.layers.as_slice().into(),
    }
}
