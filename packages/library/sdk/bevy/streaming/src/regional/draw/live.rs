//! Keep the authored scene and all its siblings. Only the inactive mesh of
//! this placement can receive writes before the transaction commits.
use super::pool::Changes;
use crate::regional::{
    AshfoxRegionalState,
    quads::{LiveModel, Run, width},
};
use bevy::{
    camera::primitives::{Aabb, MeshAabb},
    gltf::{Gltf, GltfMesh},
    mesh::{Indices, VertexAttributeValues as Values},
    prelude::*,
    render::{mesh::allocator::MeshAllocator, renderer::RenderQueue},
};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

#[derive(Component)]
pub(super) struct Placement {
    id: String,
    serial: u64,
    inside: bool,
    shown: Option<Arc<LiveModel>>,
}
impl Placement {
    pub fn new(id: &str, serial: u64, inside: bool) -> Self {
        Self {
            id: id.to_owned(),
            serial,
            inside,
            shown: None,
        }
    }
}

pub(super) struct Upload {
    mesh: Handle<Mesh>,
    first: u64,
    stride: u64,
    data: Vec<u8>,
    indices: Vec<(u64, Vec<u8>)>,
    ready: Arc<AtomicBool>,
}

impl Upload {
    pub fn write(&self, allocator: &MeshAllocator, queue: &RenderQueue) -> bool {
        if Arc::strong_count(&self.ready) == 1 {
            return true;
        }
        let Some(v) = allocator.mesh_vertex_slice(&self.mesh.id()) else {
            return false;
        };
        let Some(i) = allocator.mesh_index_slice(&self.mesh.id()) else {
            return false;
        };
        if !self.data.is_empty() {
            queue.write_buffer(
                v.buffer,
                (u64::from(v.range.start) + self.first) * self.stride,
                &self.data,
            );
        }
        for (offset, bytes) in &self.indices {
            queue.write_buffer(i.buffer, (u64::from(i.range.start) + offset) * 4, bytes);
        }
        self.ready.store(true, Ordering::Release);
        true
    }
}

struct Page {
    mesh: Handle<Mesh>,
    vertices: usize,
    indices: usize,
    removed: Vec<u32>,
    ready: Arc<AtomicBool>,
}
#[derive(Default)]
struct Part {
    used: bool,
    current: Option<Page>,
    spare: Option<Page>,
}
#[derive(Default)]
struct Buffers {
    parts: HashMap<AssetId<Mesh>, Part>,
    pending: Option<Arc<LiveModel>>,
    active: Option<Arc<LiveModel>>,
}

fn reserve(
    base: &Mesh,
    extra: usize,
    tail: usize,
    indices: &[u32],
    assets: &mut Assets<Mesh>,
) -> Result<Page, String> {
    let mut mesh = base.clone();
    let vertices = extra.max(base.count_vertices() / 8);
    let capacity = base.count_vertices() + vertices;
    for (_, attr) in mesh.attributes_mut() {
        match attr {
            Values::Float32x2(v) => v.resize(capacity, [0.; 2]),
            Values::Float32x3(v) => v.resize(capacity, [0.; 3]),
            Values::Float32x4(v) => v.resize(capacity, [0.; 4]),
            Values::Uint16x4(v) => v.resize(capacity, [0; 4]),
            _ => return Err("unexpected placement attribute".into()),
        }
    }
    let mut data = indices.to_vec();
    let count = tail.max(indices.len().div_ceil(48) * 6);
    data.resize(indices.len() + count, 0);
    mesh.insert_indices(Indices::U32(data));
    Ok(Page {
        mesh: assets.add(mesh),
        vertices,
        indices: count,
        removed: Vec::new(),
        ready: default(),
    })
}

fn semantic(id: bevy::mesh::MeshVertexAttributeId) -> Result<&'static str, String> {
    for (attr, name) in [
        (Mesh::ATTRIBUTE_POSITION, "POSITION"),
        (Mesh::ATTRIBUTE_NORMAL, "NORMAL"),
        (Mesh::ATTRIBUTE_UV_0, "TEXCOORD_0"),
        (Mesh::ATTRIBUTE_UV_1, "TEXCOORD_1"),
        (Mesh::ATTRIBUTE_TANGENT, "TANGENT"),
        (Mesh::ATTRIBUTE_COLOR, "COLOR_0"),
        (Mesh::ATTRIBUTE_JOINT_INDEX, "JOINTS_0"),
        (Mesh::ATTRIBUTE_JOINT_WEIGHT, "WEIGHTS_0"),
    ] {
        if attr.id == id {
            return Ok(name);
        }
    }
    Err("unexpected live attribute".into())
}

fn vertices(base: &Mesh, run: &Run, live: &LiveModel) -> Result<(Vec<u8>, Aabb), String> {
    let mut offsets = HashMap::new();
    let mut stride = 0;
    for name in &run.layout {
        offsets.insert(name.as_str(), stride);
        stride += width(name)? as usize * 4;
    }
    let first = run.offset + run.indices as usize * 4;
    let raw = &live.bytes[first..first + run.vertices as usize * 4];
    let bounds = base.get_aabb().ok_or("missing placement bounds")?;
    let (mut min, mut max) = (Vec3::from(bounds.min()), Vec3::from(bounds.max()));
    let mut data = Vec::with_capacity(raw.len());
    for row in raw.chunks_exact(stride) {
        // POSITION is first in the validated stream, in the authored node frame.
        let point = Vec3::from_array(std::array::from_fn(|i| {
            f32::from_le_bytes(row[i * 4..i * 4 + 4].try_into().unwrap())
        }));
        min = min.min(point);
        max = max.max(point);
        for (attr, _) in base.attributes() {
            let name = semantic(attr.id)?;
            if name == "TEXCOORD_1" && !offsets.contains_key(name) {
                data.extend_from_slice(&[0; 8]);
                continue;
            }
            let offset = *offsets.get(name).ok_or("missing live attribute")?;
            let bytes = &row[offset..offset + width(name)? as usize * 4];
            if name == "JOINTS_0" {
                for word in bytes.chunks_exact(4) {
                    let id = f32::from_le_bytes(word.try_into().unwrap());
                    if !(0.0..=65535.).contains(&id) || id.fract() != 0. {
                        return Err("invalid rigid joint".into());
                    }
                    data.extend_from_slice(&(id as u16).to_le_bytes());
                }
            } else {
                data.extend_from_slice(bytes);
            }
        }
    }
    if data.len() != raw.len() / stride * base.get_vertex_size() as usize {
        return Err("invalid live vertex layout".into());
    }
    Ok((data, Aabb::from_min_max(min, max)))
}

impl Part {
    fn stage(
        &mut self,
        base: &Mesh,
        assets: &mut Assets<Mesh>,
        live: &LiveModel,
        run: &Run,
        changes: &Changes,
    ) -> Result<(), String> {
        let original: Vec<u32> = match base.indices() {
            Some(i) => i.iter().map(|v| v as u32).collect(),
            None => (0..base.count_vertices() as u32).collect(),
        };
        if original.len() != run.count as usize {
            return Err("wrong authored index count".into());
        }
        let (data, bounds) = vertices(base, run, live)?;
        let stride = base.get_vertex_size();
        let extra = data.len() / stride as usize;
        let tail = run.indices as usize;
        // Only a completed upload makes the recorded removals valid for reuse.
        let spare = self
            .spare
            .take()
            .filter(|p| p.ready.load(Ordering::Acquire));
        let mut page = match spare {
            Some(p) if p.vertices >= extra && p.indices >= tail => p,
            _ => reserve(base, extra, tail, &original, assets)?,
        };
        // Swapping Mesh3d refreshes culling. A tracked asset write would also
        // re-upload the entire CPU mesh over the queued GPU ranges.
        assets
            .get_mut_untracked(&page.mesh)
            .ok_or("missing live page")?
            .final_aabb = Some(bounds.into());
        let mut indices = Vec::new();
        for pair in page.removed.chunks_exact(2) {
            let start = pair[0] as usize;
            let data = original[start..start + pair[1] as usize]
                .iter()
                .flat_map(|i| i.to_le_bytes())
                .collect();
            indices.push((start as u64, data));
        }
        for pair in run.removed.chunks_exact(2) {
            indices.push((u64::from(pair[0]), vec![0; pair[1] as usize * 4]));
        }
        let first = base.count_vertices() as u32;
        let mut more = Vec::with_capacity(page.indices * 4);
        for i in live.bytes[run.offset..run.offset + tail * 4].chunks_exact(4) {
            more.extend_from_slice(
                &(first + u32::from_le_bytes(i.try_into().unwrap())).to_le_bytes(),
            );
        }
        more.resize(page.indices * 4, 0);
        indices.push((u64::from(run.count), more));
        page.removed.clone_from(&run.removed);
        page.ready = default();
        changes.placement(Upload {
            mesh: page.mesh.clone(),
            first: u64::from(first),
            stride,
            data,
            indices,
            ready: page.ready.clone(),
        });
        self.spare = Some(page);
        Ok(())
    }
}

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Resources<'w> {
    files: Res<'w, Assets<Gltf>>,
    meshes: Res<'w, Assets<GltfMesh>>,
    shapes: ResMut<'w, Assets<Mesh>>,
    changes: Res<'w, Changes>,
}

impl Buffers {
    fn stage(
        &mut self,
        live: &Arc<LiveModel>,
        file: &Gltf,
        inside: bool,
        shapes: &mut Assets<Mesh>,
        meshes: &Assets<GltfMesh>,
        changes: &Changes,
    ) -> Result<bool, String> {
        if self.active.as_ref().is_some_and(|v| Arc::ptr_eq(v, live)) {
            return Ok(true);
        }
        if !self.pending.as_ref().is_some_and(|v| Arc::ptr_eq(v, live)) {
            self.pending = None;
            for part in self.parts.values_mut() {
                part.used = false;
            }
            let role = if inside { "interior" } else { "exterior" };
            for run in live.runs.iter().filter(|r| r.role == role) {
                let handle = file.meshes.get(run.m).ok_or("invalid live mesh")?;
                let part = meshes
                    .get(handle)
                    .and_then(|mesh| mesh.primitives.get(run.p))
                    .ok_or("invalid live primitive")?;
                let base = shapes
                    .get(&part.mesh)
                    .ok_or("nonresident placement")?
                    .clone();
                let held = self.parts.entry(part.mesh.id()).or_default();
                held.stage(&base, shapes, live, run, changes)?;
                held.used = true;
            }
            self.pending = Some(live.clone());
        }
        Ok(self.parts.values().filter(|p| p.used).all(|p| {
            p.spare
                .as_ref()
                .is_some_and(|s| s.ready.load(Ordering::Acquire))
        }))
    }
    fn commit(&mut self, live: &Arc<LiveModel>) {
        if self.active.as_ref().is_some_and(|v| Arc::ptr_eq(v, live)) {
            return;
        }
        for part in self.parts.values_mut() {
            if part.used {
                std::mem::swap(&mut part.current, &mut part.spare);
            } else if part.current.is_some() {
                part.spare = part.current.take();
            }
        }
        self.active = self.pending.take();
    }
}

#[derive(Component)]
pub(super) struct Original(Handle<Mesh>);

type Key = (u64, String, bool);
#[derive(Default)]
pub(super) struct Placements(HashMap<Key, Buffers>);

pub(super) fn update(
    mut commands: Commands,
    mut state: ResMut<AshfoxRegionalState>,
    mut assets: Resources,
    mut held: Local<Placements>,
    mut roots: Query<(
        Entity,
        &mut Placement,
        Option<&mut ashfox_bevy_look::interiors::RoomLighting>,
    )>,
    children: Query<&Children>,
    mut meshes: Query<(&mut Mesh3d, Option<&Original>)>,
) {
    let mut keep = std::collections::HashSet::new();
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        let mut waiting = false;
        let source = open.pending.as_ref().map_or(&open.source, |p| &p.source);
        let mut failure = None;
        for (entity, mut root, light) in &mut roots {
            if root.serial != open.serial {
                continue;
            }
            let Some(&at) = source.active.get(&root.id) else {
                continue;
            };
            let live = &source.live[&at];
            let key = (root.serial, root.id.clone(), root.inside);
            keep.insert(key.clone());
            if root.shown.as_ref().is_some_and(|v| Arc::ptr_eq(v, live)) {
                continue;
            }
            let buffers = held.0.entry(key).or_default();
            let Some(file) = open
                .picture
                .models
                .file(live.source, root.inside)
                .and_then(|h| assets.files.get(h))
            else {
                waiting = true;
                continue;
            };
            match buffers.stage(
                live,
                file,
                root.inside,
                &mut assets.shapes,
                &assets.meshes,
                &assets.changes,
            ) {
                Ok(false) => {
                    waiting = true;
                    continue;
                }
                Err(why) => {
                    failure = Some(why);
                    break;
                }
                Ok(true) => {}
            }
            if open.pending.is_some() {
                continue;
            }
            let mut bound = false;
            buffers.commit(live);
            for child in children.iter_descendants::<Children>(entity) {
                let Ok((mut mesh, original)) = meshes.get_mut(child) else {
                    continue;
                };
                bound = true;
                let base = original.map_or(&mesh.0, |o| &o.0);
                let Some(part) = buffers.parts.get(&base.id()) else {
                    continue;
                };
                let next = part
                    .current
                    .as_ref()
                    .map_or(base, |page| &page.mesh)
                    .clone();
                if original.is_none() {
                    commands.entity(child).insert(Original(base.clone()));
                }
                mesh.0 = next;
            }
            if !bound {
                continue;
            }
            if let Some(mut light) = light {
                let header = &open.index.header;
                open.picture.models.relight(
                    &root.id,
                    live.source,
                    &mut light,
                    &header.archetypes[at],
                    header.block_meters as f32,
                );
            }
            root.shown = Some(live.clone());
        }
        if let Some(p) = open.pending.as_mut() {
            p.geometry_waiting = waiting;
            if failure.is_some() {
                p.failure = failure;
            }
        } else if failure.is_some() {
            open.failure = failure;
        }
    }
    held.0.retain(|key, _| keep.contains(key));
}
