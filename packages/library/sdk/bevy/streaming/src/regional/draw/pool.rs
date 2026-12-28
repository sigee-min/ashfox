//! Mesh pages are ordinary Bevy meshes. Only a page enters Bevy's visibility,
//! shadow and indirect batching paths. Keep a GPU copy of the authored index
//! ranges so a coverage change never reads vertices or uploads indices again.
use super::material::RegionalTerrainMaterial;
use super::mesh::GRID;
use super::spawn::place;
use ashfox_bevy_foundation::regional::TileKey;
use ashfox_bevy_foundation::{AshfoxOriginConfig, FloatingOriginRoot, GridCell};
use ashfox_bevy_look::AshfoxWaterMaterial;
use bevy::{
    asset::RenderAssetUsages,
    camera::{primitives::Aabb, visibility::NoAutoAabb},
    light::NotShadowCaster,
    math::DVec3,
    mesh::{Indices, MeshTag, VertexAttributeValues as Values},
    prelude::*,
    render::{
        Extract,
        mesh::allocator::MeshAllocator,
        render_asset::RenderAssets,
        render_resource::{Buffer, BufferDescriptor, BufferUsages},
        renderer::{RenderDevice, RenderQueue},
        storage::{GpuShaderBuffer, ShaderBuffer},
    },
};
use std::{
    ops::Range,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

pub(super) const SLICE: usize = 256 << 10;

enum Change {
    Layer(super::textures::Transfer),
    Storage(Handle<ShaderBuffer>, u64, Vec<u8>, usize),
    Geometry {
        mesh: Handle<Mesh>,
        first: u32,
        stride: usize,
        data: Vec<u8>,
        original: Buffer,
        offset: u64,
        indices: Vec<u8>,
        cursor: usize,
    },
    Indices(Handle<Mesh>, Buffer, Range<u32>, u64, bool),
    Retire(Arc<AtomicBool>),
}

#[derive(Resource, Default)]
pub(super) struct Changes(Mutex<Vec<Change>>);
impl Changes {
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
    pub(super) presentation: Option<Arc<AtomicBool>>,
}

impl Pending {
    pub(super) fn storage_pending(&self) -> bool {
        self.transfers
            .iter()
            .any(|c| matches!(c, Change::Storage(..)))
    }

    pub(super) fn writing(&self, id: AssetId<Mesh>) -> bool {
        self.transfers
            .iter()
            .any(|change| matches!(change,Change::Geometry{mesh,..} if mesh.id()==id))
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
        .open
        .as_ref()
        .filter(|o| !o.announced && !o.picture.interiors.inside_pending)
        .filter(|o| o.stream.stats().ready_for_view)
        .map(|open| open.picture.presented.clone());
    pending.extracted = (!state.filling_spawn()).then(std::time::Instant::now);
    pending.transfers.append(&mut source.0.lock().unwrap());
}

pub(super) fn write(
    mut pending: ResMut<Pending>,
    device: Res<RenderDevice>,
    queue: Res<RenderQueue>,
    allocator: Res<MeshAllocator>,
    buffers: Res<RenderAssets<GpuShaderBuffer>>,
    images: Res<RenderAssets<bevy::render::texture::GpuImage>>,
    mut allowance: Local<f64>,
) {
    if pending.transfers.is_empty() {
        return;
    }
    let mut encoder = None;
    let mut retiring = Vec::new();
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
                // Visibility flags and retirement clears stay atomic with index changes.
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
            Change::Geometry {
                mesh,
                first,
                stride,
                data,
                original,
                offset,
                indices,
                cursor,
            } => {
                let Some(slice) = allocator.mesh_vertex_slice(&mesh.id()) else {
                    delayed = true;
                    return true;
                };
                // Keep the page hidden until both the retained indices and the vertex
                // slice have been written. Queue writes require four-byte alignment.
                let begin = u64::from(slice.range.start + *first) * *stride as u64;
                while *cursor < indices.len() + data.len() {
                    if exhausted() {
                        delayed = true;
                        return true;
                    }
                    let (buffer, base, src, at) = if *cursor < indices.len() {
                        (&*original, *offset, indices.as_slice(), *cursor)
                    } else {
                        (
                            slice.buffer,
                            begin,
                            data.as_slice(),
                            *cursor - indices.len(),
                        )
                    };
                    let end = src.len().min(at + SLICE);
                    queue.write_buffer(buffer, base + at as u64, &src[at..end]);
                    *cursor += end - at;
                }
            }
            Change::Indices(mesh, source, range, width, visible) => {
                let Some(slice) = allocator.mesh_index_slice(&mesh.id()) else {
                    delayed = true;
                    return true;
                };
                let encoder =
                    encoder.get_or_insert_with(|| device.create_command_encoder(&default()));
                let dst = u64::from(slice.range.start + range.start) * *width;
                let size = range.len() as u64 * *width;
                if *visible {
                    encoder.copy_buffer_to_buffer(
                        source,
                        u64::from(range.start) * *width,
                        slice.buffer,
                        dst,
                        size,
                    );
                } else {
                    encoder.clear_buffer(slice.buffer, dst, Some(size));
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

#[derive(Clone)]
struct Space {
    vertices: Range<u32>,
    indices: Range<u32>,
}
#[derive(PartialEq)]
pub(super) enum Surface {
    Ground(Handle<RegionalTerrainMaterial>, u32),
    Water(Handle<AshfoxWaterMaterial>),
    Plant(Entity),
}

struct Page {
    surface: Surface,
    key: TileKey,
    origin: DVec3,
    entity: Entity,
    mesh: Handle<Mesh>,
    original: Buffer,
    width: u64,
    free: Vec<Space>,
    visible: usize,
    occupied: usize,
    bounds: Aabb,
}
/// Only the first visible slot and the last hidden one touch Bevy visibility.
pub(super) fn visibility(commands: &mut Commands, entity: Entity, count: &mut usize, show: bool) {
    let before = *count;
    if show {
        *count += 1;
    } else {
        *count -= 1;
    }
    if (before == 0) != (*count == 0) {
        commands.entity(entity).insert(if show {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        });
    }
}
struct Retired {
    page: usize,
    space: Space,
    done: Arc<AtomicBool>,
}
#[derive(Default)]
pub(super) struct Pool {
    pages: Vec<Page>,
    retired: Vec<Retired>,
}
pub(super) struct Slot {
    page: usize,
    space: Space,
    // Closing runs in reverse source order, then the body.
    runs: Vec<(Range<u32>, Option<TileKey>)>,
    mask: u8,
}

pub(super) struct Batch<'a, 'w, 's> {
    pub commands: &'a mut Commands<'w, 's>,
    pub meshes: &'a mut Assets<Mesh>,
    pub device: &'a RenderDevice,
    pub changes: &'a Changes,
    pub config: &'a AshfoxOriginConfig,
    pub anchor: GridCell,
}

impl Pool {
    pub fn clear(self, commands: &mut Commands) {
        for page in self.pages {
            commands.entity(page.entity).try_despawn();
        }
    }

    fn reclaim(&mut self) {
        self.retired.retain(|old| {
            if !old.done.load(Ordering::Acquire) {
                return true;
            }
            let page = &mut self.pages[old.page];
            page.occupied -= 1;
            let free = &mut page.free;
            free.push(old.space.clone());
            free.sort_unstable_by_key(|s| s.vertices.start);
            free.dedup_by(|b, a| {
                if a.vertices.end != b.vertices.start || a.indices.end != b.indices.start {
                    return false;
                }
                a.vertices.end = b.vertices.end;
                a.indices.end = b.indices.end;
                true
            });
            false
        });
    }

    pub fn retire(&mut self, slot: Slot, batch: &mut Batch) {
        let changes = batch.changes;
        let page = &mut self.pages[slot.page];
        let mut writes = changes.0.lock().unwrap();
        if slot.mask != 0 {
            visibility(batch.commands, page.entity, &mut page.visible, false);
            writes.push(Change::Indices(
                page.mesh.clone(),
                page.original.clone(),
                slot.space.indices.clone(),
                page.width,
                false,
            ));
        }
        drop(writes);
        let done = changes.retire();
        self.retired.push(Retired {
            page: slot.page,
            space: slot.space,
            done,
        });
    }

    pub fn show(
        &mut self,
        slot: &mut Slot,
        visible: bool,
        shown: &std::collections::HashSet<TileKey>,
        changes: &Changes,
        commands: &mut Commands,
    ) {
        let page = &mut self.pages[slot.page];
        let before = slot.mask != 0;
        for (i, (run, against)) in slot.runs.iter().enumerate() {
            let draw = visible && against.is_none_or(|key| !shown.contains(&key));
            if draw != (slot.mask & (1 << i) != 0) {
                slot.mask ^= 1 << i;
                changes.0.lock().unwrap().push(Change::Indices(
                    page.mesh.clone(),
                    page.original.clone(),
                    run.clone(),
                    page.width,
                    draw,
                ));
            }
        }
        if before != (slot.mask != 0) {
            visibility(commands, page.entity, &mut page.visible, !before);
        }
    }

    pub fn upload(
        &mut self,
        batch: &mut Batch,
        key: TileKey,
        origin: DVec3,
        mut mesh: Mesh,
        surface: Surface,
        geometry: (Vec3, &[(TileKey, u32)]),
    ) -> (Slot, AssetId<Mesh>) {
        self.reclaim();
        let (scale, walls) = geometry;
        let vertices = mesh.count_vertices() as u32;
        let count = mesh.indices().map_or(vertices, |i| i.len() as u32);
        // Copies and clears are four-byte aligned. A run of quads has
        // even length, so a regular page needs only 16-bit indices.
        let narrow = vertices <= 1 << 16
            && count.is_multiple_of(2)
            && walls.iter().all(|(_, n)| n.is_multiple_of(2));
        let width = if narrow { 2 } else { 4 };
        // A tile spans two grid ticks per column at every level.
        let ticks = match surface {
            Surface::Ground(_, side) => i64::from(side) * 2,
            _ => 0,
        };
        let shift = |base: TileKey| [key.x - base.x, key.z - base.z].map(|d| i64::from(d) * ticks);
        let found = self.pages.iter().enumerate().find_map(|(i, page)| {
            if width != page.width
                || surface != page.surface
                || (page.occupied > 0
                    && (key.level != page.key.level
                        || key.x.abs_diff(page.key.x) > 127
                        || key.z.abs_diff(page.key.z) > 127))
            {
                return None;
            }
            let at = page.free.iter().position(|s| {
                s.vertices.len() >= vertices as usize && s.indices.len() >= count as usize
            })?;
            if page.occupied > 0
                && let Some(Values::Sint16x4(grid)) = mesh.attribute(GRID)
            {
                let [dx, dz] = shift(page.key);
                if grid.iter().any(|&[x, _, z, _]| {
                    !(-32767..=32767).contains(&(i64::from(x) + dx))
                        || !(-32767..=32767).contains(&(i64::from(z) + dz))
                }) {
                    return None;
                }
            }
            Some((i, at))
        });
        let (index, at) = found.unwrap_or_else(|| {
            self.pages
                .push(Page::new(batch, key, origin, &mesh, surface, scale, width));
            (self.pages.len() - 1, 0)
        });
        let page = &mut self.pages[index];
        if page.occupied == 0 && page.key != key {
            page.key = key;
            page.origin = origin;
            page.bounds = Aabb::default();
            batch
                .commands
                .entity(page.entity)
                .insert(place(origin, batch.config, batch.anchor).unwrap());
        }
        page.occupied += 1;
        let rest = &mut page.free[at];
        let space = Space {
            vertices: rest.vertices.start..rest.vertices.start + vertices,
            indices: rest.indices.start..rest.indices.start + count,
        };
        rest.vertices.start += vertices;
        rest.indices.start += count;
        let delta = (origin - page.origin).as_vec3();
        let bounds = if let Some(Values::Sint16x4(grid)) = mesh.attribute_mut(GRID) {
            super::mesh::rebase(grid, scale, shift(page.key))
        } else {
            let Some(Values::Float32x3(points)) = mesh.attribute_mut(Mesh::ATTRIBUTE_POSITION)
            else {
                unreachable!()
            };
            for p in &mut *points {
                *p = (Vec3::from(*p) + delta).to_array();
            }
            Aabb::enclosing(points.iter().copied().map(Vec3::from)).unwrap_or_default()
        };
        page.bounds = if page.occupied == 1 {
            bounds
        } else {
            Aabb::from_min_max(
                page.bounds.min().min(bounds.min()).into(),
                page.bounds.max().max(bounds.max()).into(),
            )
        };
        batch.commands.entity(page.entity).insert(page.bounds);
        let indices = mesh
            .remove_indices()
            .unwrap_or_else(|| Indices::U32((0..vertices).collect()));
        let rebased = indices.iter().map(|i| i as u32 + space.vertices.start);
        mesh.insert_indices(if narrow {
            Indices::U16(
                rebased
                    .map(|i| u16::try_from(i).expect("page vertex"))
                    .collect(),
            )
        } else {
            Indices::U32(rebased.collect())
        });
        let data = mesh.create_packed_vertex_buffer_data();
        batch.changes.0.lock().unwrap().push(Change::Geometry {
            cursor: 0,
            mesh: page.mesh.clone(),
            first: space.vertices.start,
            stride: data.len() / vertices as usize,
            data,
            original: page.original.clone(),
            offset: u64::from(space.indices.start) * width,
            indices: mesh.get_index_buffer_bytes().unwrap().to_vec(),
        });
        let mut runs = Vec::new();
        let mut end = space.indices.end;
        for &(neighbor, len) in walls.iter().rev() {
            runs.push((end - len..end, Some(neighbor)));
            end -= len;
        }
        if end > space.indices.start {
            runs.push((space.indices.start..end, None));
        }

        (
            Slot {
                page: index,
                space,
                runs,
                mask: 0,
            },
            page.mesh.id(),
        )
    }
}

impl Page {
    fn new(
        batch: &mut Batch,
        key: TileKey,
        origin: DVec3,
        mesh: &Mesh,
        surface: Surface,
        scale: Vec3,
        width: u64,
    ) -> Self {
        let vertices = mesh.count_vertices() as u32;
        let count = mesh.indices().map_or(vertices, |i| i.len() as u32);
        let narrow = width == 2;
        // Bevy submits the entire index allocation, even the cleared tail.
        // Keep regular pages small and fit oversized chunks exactly.
        let n = vertices.max(1 << 13);
        let m = count.max(n / 4 * 6);
        let mut empty = Mesh::new(mesh.primitive_topology(), RenderAssetUsages::RENDER_WORLD);
        let len = n as usize;
        for (&attribute, values) in mesh.attributes() {
            let empty_values = match values {
                Values::Sint16x4(_) => Values::Sint16x4(vec![[0; 4]; len]),
                Values::Uint16x2(_) => Values::Uint16x2(vec![[0; 2]; len]),
                Values::Uint8x4(_) => Values::Uint8x4(vec![[0; 4]; len]),
                Values::Uint16x4(_) => Values::Uint16x4(vec![[0; 4]; len]),
                Values::Float32x2(_) => Values::Float32x2(vec![[0.; 2]; len]),
                Values::Float32x3(_) => Values::Float32x3(vec![[0.; 3]; len]),
                Values::Float32x4(_) => Values::Float32x4(vec![[0.; 4]; len]),
                _ => unreachable!("regional vertex format"),
            };
            empty.insert_attribute(attribute, empty_values);
        }
        empty.insert_indices(if narrow {
            Indices::U16(vec![0; m as usize])
        } else {
            Indices::U32(vec![0; m as usize])
        });
        let mesh = batch.meshes.add(empty);
        let original = batch.device.create_buffer(&BufferDescriptor {
            label: Some("regional index runs"),
            size: u64::from(m) * width,
            usage: BufferUsages::COPY_SRC | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let placed = place(origin, batch.config, batch.anchor).unwrap();
        let components = (Mesh3d(mesh.clone()), placed, FloatingOriginRoot, NoAutoAabb);
        let entity = match &surface {
            Surface::Ground(handle, _) => batch
                .commands
                .spawn((
                    components,
                    MeshMaterial3d(handle.clone()),
                    MeshTag::new(scale.y.to_bits()),
                ))
                .id(),
            Surface::Water(handle) => batch
                .commands
                .spawn((components, MeshMaterial3d(handle.clone()), NotShadowCaster))
                .id(),
            Surface::Plant(part) => {
                let mut original = batch.commands.entity(*part);
                original
                    .clone_and_spawn()
                    .remove::<ChildOf>()
                    .insert((components, Visibility::Inherited))
                    .id()
            }
        };
        // Extract the actual vertex layout and material immediately so Bevy can
        // specialize while the page fills. Zero indices emit no fragments until show().
        Self {
            key,
            origin,
            mesh,
            original,
            width,
            entity,
            surface,
            bounds: Aabb::default(),
            visible: 0,
            occupied: 0,
            free: vec![Space {
                vertices: 0..n,
                indices: 0..m,
            }],
        }
    }
}
