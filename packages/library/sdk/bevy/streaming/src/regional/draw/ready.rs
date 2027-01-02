//! When the GPU holds a tile. A tile is reported only after the render world has prepared every
//! mesh and material it is drawn with, so a swap never shows a hole.

use ashfox_bevy_foundation::regional::TileKey;
use ashfox_voxel_core::Error;
use bevy::asset::{AssetId, Handle, UntypedAssetId};
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Local, Res, ResMut};
use bevy::image::Image;
use bevy::mesh::Mesh;
use bevy::pbr::PreparedMaterial;
use bevy::render::erased_render_asset::ErasedRenderAssets;
use bevy::render::render_asset::RenderAssets;
use bevy::render::{
    Extract,
    mesh::{RenderMesh, RenderMeshBufferInfo, allocator::MeshAllocator},
    render_resource::{Buffer, BufferDescriptor, BufferUsages},
    renderer::{RenderDevice, RenderQueue},
    storage::{GpuShaderBuffer, ShaderBuffer},
};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

/// The assets one tile waits for.
pub(crate) struct Waiting {
    pub(super) layers: Vec<Arc<std::sync::atomic::AtomicU8>>,
    pub(crate) meshes: Vec<AssetId<Mesh>>,
    pub(crate) materials: Vec<UntypedAssetId>,
}

/// The serial of a world and a tile of it.
pub(crate) type Upload = (u64, TileKey);

#[derive(Default)]
struct Queue {
    waiting: HashMap<Upload, Waiting>,
    done: Vec<Upload>,
}

/// Shared by the main and the render world.
#[derive(Resource, Clone, Default)]
pub(crate) struct Uploads(Arc<Mutex<Queue>>);

impl Uploads {
    fn queue<T>(&self, run: impl FnOnce(&mut Queue) -> T) -> T {
        run(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub(crate) fn wait(&self, upload: Upload, assets: Waiting) {
        self.queue(|q| q.waiting.insert(upload, assets));
    }

    pub(crate) fn forget(&self, upload: Upload) {
        self.queue(|q| {
            q.waiting.remove(&upload);
            q.done.retain(|&done| done != upload);
        });
    }

    /// Forgets what closed worlds still wait for.
    pub(crate) fn keep(&self, open: impl Fn(u64) -> bool) {
        self.queue(|q| q.waiting.retain(|&(serial, _), _| open(serial)));
    }

    /// The tiles the GPU has taken since the last call.
    pub(crate) fn take(&self) -> Vec<Upload> {
        self.queue(|q| std::mem::take(&mut q.done))
    }
}

/// Runs in the render world once the assets of the frame are prepared.
pub(crate) fn confirm(
    uploads: Res<Uploads>,
    pipelines: Res<bevy::render::render_resource::PipelineCache>,
    pending: Res<Pending>,
    allocator: Res<MeshAllocator>,
    meshes: Res<RenderAssets<RenderMesh>>,
    materials: Res<ErasedRenderAssets<PreparedMaterial>>,
) {
    uploads.queue(|queue| {
        // Bevy keeps synchronously created pipelines on the retry list until
        // its next pass. Check their actual state after this frame's render.
        for presented in &pending.presentation {
            let ready = pipelines.pipelines().all(|p| {
                matches!(
                    p.state,
                    bevy::render::render_resource::CachedPipelineState::Ok(_)
                )
            });
            presented.store(ready, Ordering::Release);
        }
        if pending.storage_pending() {
            return;
        }
        let held = |assets: &Waiting| {
            assets.layers.iter().all(super::textures::uploaded)
                && assets.meshes.iter().all(|&id| {
                    meshes.get(id).is_some_and(|mesh| {
                        allocator.mesh_vertex_slice(&id).is_some()
                            && (matches!(mesh.buffer_info, RenderMeshBufferInfo::NonIndexed)
                                || allocator.mesh_index_slice(&id).is_some())
                    })
                })
                && assets
                    .materials
                    .iter()
                    .all(|&id| materials.get(id).is_some())
        };
        let done = &mut queue.done;
        queue.waiting.retain(|&key, assets| {
            let held = held(assets);
            if held {
                done.push(key);
            }
            !held
        });
    });
}

pub(super) const SLICE: usize = 256 << 10;

enum Change {
    Layer(super::textures::Transfer),
    Copy(
        Handle<Image>,
        u32,
        Handle<Image>,
        u32,
        std::sync::Weak<std::sync::atomic::AtomicU8>,
    ),
    Storage(Handle<ShaderBuffer>, u64, Vec<u8>, usize),
    Retire(Arc<AtomicBool>),
}

#[derive(Resource, Default)]
pub(super) struct Changes(Mutex<Vec<Change>>);
impl Changes {
    pub fn copy(
        &self,
        old: Handle<Image>,
        from: u32,
        new: Handle<Image>,
        to: u32,
        left: std::sync::Weak<std::sync::atomic::AtomicU8>,
    ) {
        self.0
            .lock()
            .unwrap()
            .push(Change::Copy(old, from, new, to, left));
    }
    pub fn layer(&self, layer: super::textures::Transfer) {
        self.0.lock().unwrap().push(Change::Layer(layer));
    }
    pub fn storage(&self, buffer: &Handle<ShaderBuffer>, offset: u64, bytes: Vec<u8>) {
        self.0
            .lock()
            .unwrap()
            .push(Change::Storage(buffer.clone(), offset, bytes, 0));
    }
    pub fn retire(&self) -> Arc<AtomicBool> {
        let done = Arc::new(AtomicBool::default());
        self.0.lock().unwrap().push(Change::Retire(done.clone()));
        done
    }
}
#[derive(Resource, Default)]
pub(super) struct Pending {
    transfers: Vec<Change>,
    extracted: Option<std::time::Instant>,
    presentation: Vec<Arc<AtomicBool>>,
}

impl Pending {
    fn storage_pending(&self) -> bool {
        self.transfers
            .iter()
            .any(|c| matches!(c, Change::Storage(..)))
    }
}

pub(super) fn extract(
    source: Extract<Res<Changes>>,
    state: Extract<Res<crate::regional::AshfoxRegionalState>>,
    mut pending: ResMut<Pending>,
) {
    // With pipelined rendering, Cleanup can overlap the next main update.
    // Acknowledge only the generation carried by this extraction.
    pending.presentation = state
        .slots
        .iter()
        .filter_map(|s| s.open.as_ref())
        .filter(|o| !o.announced && o.picture.voxel_ready && !o.picture.interiors.inside_pending)
        .filter(|o| o.stream.stats().ready_for_view)
        .map(|open| open.picture.presented.clone())
        .collect();
    pending.extracted = (!state.filling_spawn()).then(std::time::Instant::now);
    pending.transfers.append(&mut source.0.lock().unwrap());
}

pub(super) fn write(
    mut pending: ResMut<Pending>,
    queue: Res<RenderQueue>,
    device: Res<bevy::render::renderer::RenderDevice>,
    buffers: Res<RenderAssets<GpuShaderBuffer>>,
    images: Res<RenderAssets<bevy::render::texture::GpuImage>>,
    mut allowance: Local<f64>,
) {
    if pending.transfers.is_empty() {
        return;
    }
    let mut retiring = Vec::new();
    let mut encoder = None;
    let mut delayed = false;
    let start = std::time::Instant::now();
    // Account for extraction and Bevy's first-use asset preparation before
    // writing staged data. Preserve a transfer opportunity under pressure.
    let target = allowance.clamp(0.002, 0.004);
    let until = pending.extracted.map(|prepared| {
        let headroom = (target - prepared.elapsed().as_secs_f64()).max(0.00025);
        start + std::time::Duration::from_secs_f64(headroom)
    });
    let exhausted = || until.is_some_and(|end| std::time::Instant::now() >= end);
    pending.transfers.retain_mut(|change| {
        match change {
            Change::Copy(old, from, new, to, left) => {
                let Some(left) = left.upgrade() else {
                    return false;
                };
                let (Some(src), Some(dst)) = (images.get(old.id()), images.get(new.id())) else {
                    return true;
                };
                let encoder = encoder
                    .get_or_insert_with(|| device.create_command_encoder(&Default::default()));
                for level in 0..src.texture.mip_level_count() {
                    let mut a = src.texture.as_image_copy();
                    let mut b = dst.texture.as_image_copy();
                    a.mip_level = level;
                    b.mip_level = level;
                    a.origin.z = *from;
                    b.origin.z = *to;
                    let mut size = src
                        .texture
                        .size()
                        .mip_level_size(level, src.texture.dimension())
                        .physical_size(src.texture.format());
                    size.depth_or_array_layers = 1;
                    encoder.copy_texture_to_texture(a, b, size);
                }
                left.fetch_sub(1, Ordering::Release);
            }
            Change::Layer(transfer) => {
                return !transfer.write(&queue, images.get(transfer.handle.id()), exhausted);
            }
            Change::Storage(handle, offset, bytes, cursor) => {
                let Some(buffer) = buffers.get(handle.id()) else {
                    delayed = true;
                    return true;
                };
                if *offset + bytes.len() as u64 > buffer.buffer.size() {
                    delayed = true;
                    return true;
                }
                // Never split visibility flags or retirement clears.
                while *cursor < bytes.len() {
                    if bytes.len() > SLICE && exhausted() {
                        delayed = true;
                        return true;
                    }
                    let end = bytes.len().min(*cursor + SLICE);
                    queue.write_buffer(
                        &buffer.buffer,
                        *offset + *cursor as u64,
                        &bytes[*cursor..end],
                    );
                    *cursor = end;
                }
            }
            Change::Retire(done) => {
                if delayed {
                    return true;
                }
                retiring.push(done.clone())
            }
        }
        false
    });
    // A storage-only retirement must submit the pending queue writes too.
    if encoder.is_some() || !retiring.is_empty() {
        queue.submit(encoder.map(|e| e.finish()));
    }
    if let Some(prepared) = pending.extracted {
        *allowance =
            (target + (0.003 - prepared.elapsed().as_secs_f64()) * 0.25).clamp(0.002, 0.004);
    }
    if !retiring.is_empty() {
        queue.on_submitted_work_done(move || {
            for done in retiring {
                done.store(true, Ordering::Release);
            }
        });
    }
}

// Reserve only the records being written. The live free list is unchanged
// until the revision commits, so a refused upload needs no rollback.
pub(super) struct Bank {
    pub(super) buffer: Buffer,
    free: Vec<Range<usize>>,
    pending: Vec<Range<usize>>,
    retired: Vec<(Arc<AtomicBool>, Range<usize>)>,
}
impl Bank {
    pub(super) fn new(device: &RenderDevice, free: Range<usize>) -> Self {
        Self {
            buffer: device.create_buffer(&BufferDescriptor {
                label: Some("regional voxel pages"),
                size: (free.end * 4) as u64,
                usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            free: std::iter::once(free).collect(),
            pending: Vec::new(),
            retired: Vec::new(),
        }
    }
    pub(super) fn retire(&mut self, fence: Arc<AtomicBool>, span: Range<usize>) {
        self.retired.push((fence, span));
    }
    pub(super) fn commit(&mut self) {
        std::mem::swap(&mut self.free, &mut self.pending);
    }
    pub(super) fn take(&mut self, words: usize) -> Result<usize, Error> {
        let span = self
            .pending
            .iter_mut()
            .find(|r| r.len() >= words)
            .ok_or(Error::Capacity)?;
        let at = span.start;
        span.start += words;
        Ok(at)
    }
    pub(super) fn reset(&mut self) {
        self.retired.retain(|(done, span)| {
            if !done.load(Ordering::Acquire) {
                return true;
            }
            self.free.push(span.clone());
            false
        });
        self.free.sort_unstable_by_key(|r| r.start);
        self.pending.clear();
        for span in self.free.iter().filter(|r| !r.is_empty()) {
            if let Some(last) = self.pending.last_mut()
                && last.end == span.start
            {
                last.end = span.end;
            } else {
                self.pending.push(span.clone());
            }
        }
    }
}
