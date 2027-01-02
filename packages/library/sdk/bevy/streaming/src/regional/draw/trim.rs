//! Keep the ordinary material and one shared primitive for all placements.
//! A carrier set stores missing supports and the sky of the most exposed support face.
use super::voxel_material::ORDINAL;
use crate::regional::voxels::Section;
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWetMaterial};
use ashfox_voxel_core::{Anchor, Cell, Error, World as Live, WorldDiff};
use bevy::{
    asset::uuid_handle,
    mesh::{Indices, MeshVertexBufferLayoutRef, VertexAttributeValues},
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::{
        render_resource::{
            AsBindGroup, Buffer, BufferUsages, RenderPipelineDescriptor,
            SpecializedMeshPipelineError,
        },
        renderer::{RenderDevice, RenderQueue},
    },
    shader::ShaderRef,
};

const SHADER: Handle<Shader> = uuid_handle!("51a00084-31ea-4ddc-9241-38af421c6674");
#[derive(Asset, AsBindGroup, TypePath, Clone, Debug)]
/// Visibility counts for one bank of an individual placement.
pub struct VisibilityPage {
    #[storage(109, read_only, buffer, visibility(vertex))]
    data: Buffer,
}
/// Opaque or cutout retained triangles over the static wet material.
pub type Detail = ExtendedMaterial<AshfoxWetMaterial, VisibilityPage>;
/// Transmitting retained triangles over the static pane material.
pub type Window = ExtendedMaterial<AshfoxGlassMaterial, VisibilityPage>;

pub(super) fn install(app: &mut App) {
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(
            SHADER.id(),
            Shader::from_wesl(include_str!("trim.wgsl"), "ashfox_trim.wesl"),
        )
        .unwrap();
    super::voxel_material::register::<Detail>(app);
    super::voxel_material::register::<Window>(app);
}

impl MaterialExtension for VisibilityPage {
    fn vertex_shader() -> ShaderRef {
        SHADER.clone().into()
    }
    fn prepass_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }
    fn deferred_vertex_shader() -> ShaderRef {
        Self::vertex_shader()
    }
    fn specialize(
        _: &MaterialExtensionPipeline,
        desc: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        if let Some(f) = &mut desc.fragment {
            f.shader_defs.push("ASHFOX_TRIM".into());
        }
        let ordinal = layout.0.get_layout(&[ORDINAL.at_shader_location(9)])?;
        desc.vertex.buffers[0].attributes.extend(ordinal.attributes);
        Ok(())
    }
}

/// Consume the decoded primitive once, keeping only the articulated parts
/// and the exact final indices of non-cell details. No per-placement mesh.
fn retained(
    section: &Section,
    mesh: &Mesh,
    fragment: &str,
    m: usize,
    p: usize,
    cuts: &super::lamps::Exclusions,
) -> Result<Vec<(Option<usize>, Mesh)>, Error> {
    let ix = mesh.indices().ok_or(Error::Invalid)?;
    let mut owner = vec![0; ix.len()];
    section.trim.owners(fragment, (m, p), &mut owner)?;
    let vertices = mesh.count_vertices();
    let joints = match mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX) {
        Some(VertexAttributeValues::Uint16x4(values)) => Some(values),
        None => None,
        _ => return Err(Error::Invalid),
    };
    let mut groups = std::collections::BTreeMap::<_, (Vec<u32>, Vec<u32>)>::new();
    for (i, id) in ix.iter().enumerate() {
        if id >= vertices {
            return Err(Error::Length);
        }
        let moving = joints.is_some_and(|v| v[id][0] != 0);
        if moving && owner[i] != 0 {
            return Err(Error::Invalid);
        }
        if moving || owner[i] != 0 {
            let (indices, ids) = groups.entry(cuts.owner((m, p), i)).or_default();
            indices.push(id as u32);
            ids.push(owner[i]);
        }
    }
    groups
        .into_iter()
        .map(|(source, (indices, ids))| {
            let mut mesh = mesh.clone();
            if !indices.len().is_multiple_of(3) {
                return Err(Error::Invalid);
            }
            mesh.insert_indices(Indices::U32(indices));
            mesh.duplicate_vertices();
            if !mesh.contains_attribute(Mesh::ATTRIBUTE_UV_1) {
                mesh.insert_attribute(Mesh::ATTRIBUTE_UV_1, vec![[0.0f32; 2]; ids.len()]);
            }
            mesh.insert_attribute(ORDINAL, ids);
            Ok((source, mesh))
        })
        .collect()
}

pub(super) struct DetailSet {
    pub(super) placement: u64,
    anchors: Vec<Anchor>,
    pages: [VisibilityPage; 2],
    records: [Vec<[u8; 4]>; 2],
    samples: [Vec<u8>; 2],
    dirty: bool,
    pub(super) active: usize,
}
impl DetailSet {
    pub(super) fn bind(
        device: &RenderDevice,
        world: &Live,
        section: &Section,
        placement: u64,
        shown: Option<&Self>,
    ) -> Result<Self, Error> {
        let mut anchors = Vec::new();
        let words = section.trim.sets as usize + 1;
        let mut initial = vec![[0u8; 4]; words];
        for &(at, id) in &section.trim.cells {
            let support = Cell(placement, at);
            let required = match world.base(support) {
                Err(Error::Unavailable) => continue,
                result => result?,
            };
            if world.cell(support)? != required {
                initial[id as usize][0] += 1;
            }
            if required == 0 {
                return Err(Error::Invalid);
            }
            anchors.push(Anchor {
                id: u64::from(id),
                support,
                required,
            });
        }

        let size = words as u64 * 4;
        if size > device.limits().max_storage_buffer_binding_size {
            return Err(Error::Capacity);
        }
        // The buffers of a placement outlive its covers, and so does every material
        // bound to them.
        let pages = match shown.filter(|old| old.pages[0].data.size() == size) {
            Some(old) => old.pages.clone(),
            None => std::array::from_fn(|_| VisibilityPage {
                data: device.create_buffer_with_data(
                    &bevy::render::render_resource::BufferInitDescriptor {
                        label: Some("regional trim visibility"),
                        contents: initial.as_flattened(),
                        usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
                    },
                ),
            }),
        };
        Ok(Self {
            placement,
            samples: std::array::from_fn(|_| vec![0; anchors.len()]),
            dirty: false,
            anchors,
            pages,
            records: [initial.clone(), initial],
            active: 0,
        })
    }

    pub(super) fn index(sets: &[Self], placement: u64) -> Option<usize> {
        sets.binary_search_by_key(&placement, |set| set.placement)
            .ok()
    }

    fn prepare(&mut self) -> usize {
        let next = self.active ^ 1;
        if !self.dirty {
            let [src, dst] = self.samples.get_disjoint_mut([self.active, next]).unwrap();
            dst.copy_from_slice(src);
            self.dirty = true;
        }
        next
    }

    pub(super) fn sample(&mut self, key: [i32; 3], bytes: &[u8], initial: bool) {
        let bank = if initial { 0 } else { self.prepare() };
        for (anchor, sky) in self.anchors.iter().zip(&mut self.samples[bank]) {
            let (brick, j) = ashfox_voxel_core::address(anchor.support.1);
            if brick == key {
                *sky = (0..6)
                    .map(|f| bytes[2 * (4096 * f + j)] & 254)
                    .max()
                    .unwrap();
            }
        }
    }
    pub(super) fn reset(&mut self) {
        self.dirty = false;
    }
    fn resolve(&mut self, bank: usize) {
        let rows = &mut self.records[bank];
        for row in &mut *rows {
            row[1] = 0;
        }
        for (a, &sky) in self.anchors.iter().zip(&self.samples[bank]) {
            let open = &mut rows[a.id as usize][1];
            *open = (*open).max(sky);
        }
    }
    /// Writes what the first sample found. Over the buffers of `shown`, only a
    /// change is written, beside the bank that is drawn.
    pub(super) fn initialize(&mut self, queue: &RenderQueue, shown: Option<&Self>) {
        self.resolve(0);
        let shown = shown.filter(|old| old.pages[0].data.id() == self.pages[0].data.id());
        if let Some(old) = shown {
            let same = self.records[0] == old.records[old.active];
            self.active = old.active ^ usize::from(!same);
            self.records[self.active] = self.records[0].clone();
            self.samples[self.active] = self.samples[0].clone();
            if same {
                return;
            }
        }
        let records = self.records[self.active].as_flattened();
        queue.write_buffer(&self.pages[self.active].data, 0, records);
    }
    pub(super) fn stage(&mut self, queue: &RenderQueue, diff: &WorldDiff) {
        let mut changed = diff.anchors(&self.anchors).peekable();
        if !self.dirty && changed.peek().is_none() {
            return;
        }
        let next = self.active ^ 1;
        let [src, dst] = self.records.get_disjoint_mut([self.active, next]).unwrap();
        dst.copy_from_slice(src);
        for (id, show) in changed {
            let n = &mut dst[id as usize][0];
            *n = if show { *n - 1 } else { *n + 1 };
        }
        self.prepare();
        self.resolve(next);
        let samples = &self.samples;
        if self.records[next] == self.records[self.active] && samples[next] == samples[self.active]
        {
            self.dirty = false;
            return;
        }
        queue.write_buffer(&self.pages[next].data, 0, self.records[next].as_flattened());
    }
    pub(super) fn commit(&mut self) -> Option<usize> {
        if !std::mem::take(&mut self.dirty) {
            return None;
        }
        self.active ^= 1;
        Some(self.active)
    }
}

use bevy::gltf::{Gltf, GltfMesh};

#[derive(Component)]
struct Bound<M: Material> {
    generation: u64,
    owner: u64,
    pages: [Handle<M>; 2],
}

// Reloading a GLB can give it fresh Bevy asset IDs. Its verified primitive
// identity and ownership runs stay fixed for the lifetime of the generation.
pub(super) type Retained =
    std::collections::HashMap<(usize, String, usize, usize), Vec<(Option<usize>, Handle<Mesh>)>>;
type BoundQuery<M> = QueryState<(&'static Bound<M>, &'static mut MeshMaterial3d<M>)>;
pub(super) struct Bindings {
    details: BoundQuery<Detail>,
    windows: BoundQuery<Window>,
}
impl Bindings {
    pub(super) fn new(ecs: &mut World) -> Self {
        Self {
            details: ecs.query(),
            windows: ecs.query(),
        }
    }
    pub(super) fn select(&mut self, ecs: &mut World, generation: u64, owner: u64, slot: usize) {
        let key = (generation, owner);
        switch(&mut self.details, ecs, key, slot);
        switch(&mut self.windows, ecs, key, slot);
    }
}
fn switch<M: Material>(q: &mut BoundQuery<M>, ecs: &mut World, key: (u64, u64), slot: usize) {
    for (bound, mut material) in q.iter_mut(ecs) {
        if (bound.generation, bound.owner) == key && material.0 != bound.pages[slot] {
            material.0 = bound.pages[slot].clone();
        }
    }
}

fn bind<M: Material + Clone>(
    ecs: &mut World,
    entity: Entity,
    generation: u64,
    owner: u64,
    pages: &[VisibilityPage; 2],
    slot: usize,
) -> Result<(), Error>
where
    M::Data: Eq + std::hash::Hash + Clone,
{
    let handle = ecs.get::<MeshMaterial3d<M>>(entity).ok_or(Error::Invalid)?;
    let base = ecs
        .resource::<Assets<M>>()
        .get(&handle.0)
        .ok_or(Error::Unavailable)?
        .clone();
    let handles = std::array::from_fn(|i| {
        ecs.resource_mut::<Assets<ExtendedMaterial<M, VisibilityPage>>>()
            .add(ExtendedMaterial {
                base: base.clone(),
                extension: pages[i].clone(),
            })
    });
    ecs.entity_mut(entity)
        .remove::<MeshMaterial3d<M>>()
        .insert((
            MeshMaterial3d(handles[slot].clone()),
            Bound {
                generation,
                owner,
                pages: handles,
            },
        ));
    Ok(())
}

pub(super) fn partition(
    ecs: &mut World,
    pages: &mut super::voxel::Picture,
    live: &crate::regional::voxels::Resident,
    root: Entity,
    file: &Handle<Gltf>,
    (building, fragment): (&super::models::Building, &str),
    design: &ashfox_bevy_foundation::regional::RegionalArchetype,
) -> Result<(), Error> {
    use ashfox_bevy_look::impact_lights::{FixtureCaster, LightOwnerId};
    let mut cuts = None;
    let (at, name, instance) = (building.at, &building.name, &building.instance);
    let linked = live.borrow_linked();
    let generation = live.snapshot().revision().generation;
    let Some((&owner, (_, _, section))) = linked.owners.iter().find(|(_, (_, n, _))| n == name)
    else {
        return Err(Error::Invalid);
    };
    let section = &linked.data.sections[*section];
    let sets = &pages.details;
    let detail = &sets[DetailSet::index(sets, owner).ok_or(Error::Invalid)?];
    let gltf = ecs
        .resource::<Assets<Gltf>>()
        .get(file)
        .ok_or(Error::Unavailable)?;
    let meshes = ecs.resource::<Assets<GltfMesh>>();
    let extras = gltf
        .meshes
        .first()
        .and_then(|h| meshes.get(h))
        .and_then(|m| m.extras.as_ref())
        .ok_or(Error::Invalid)?;
    let json: serde_json::Value =
        serde_json::from_str(&extras.value).map_err(|_| Error::Invalid)?;
    let shapes = ecs.resource::<Assets<Mesh>>();
    section.verify_trim(fragment, &json, |m, p| {
        let primitive = meshes.get(gltf.meshes.get(m)?)?.primitives.get(p)?;
        Some(shapes.get(&primitive.mesh)?.indices()?.len())
    })?;
    let mut ids = std::collections::HashMap::new();
    for handle in &gltf.meshes {
        let model = meshes.get(handle).ok_or(Error::Unavailable)?;
        for p in &model.primitives {
            ids.insert(p.mesh.id(), (model.index, p.index));
        }
    }
    let mut children = ecs.query::<&Children>();
    let entities = children
        .query(ecs)
        .iter_descendants::<Children>(root)
        .collect::<Vec<_>>();
    for entity in entities {
        let Some(mesh) = ecs.get::<Mesh3d>(entity) else {
            continue;
        };
        if ecs
            .get::<ashfox_bevy_look::interiors::Backing>(entity)
            .is_some()
        {
            continue;
        }
        let key = mesh.id();
        let Some(&(m, p)) = ids.get(&key) else {
            continue;
        };
        let retained = match pages.retained.entry((at, fragment.to_owned(), m, p)) {
            std::collections::hash_map::Entry::Occupied(held) => held.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let mut shapes = ecs.resource_mut::<Assets<Mesh>>();
                let original = shapes.get(key).ok_or(Error::Unavailable)?;
                let cuts = cuts
                    .get_or_insert_with(|| super::lamps::Exclusions::new(design, Some(fragment)));
                entry.insert(
                    retained(section, original, fragment, m, p, cuts)?
                        .into_iter()
                        .map(|(source, m)| (source, shapes.add(m)))
                        .collect(),
                )
            }
        };
        if retained.is_empty() {
            ecs.entity_mut(entity).remove::<Mesh3d>();
            continue;
        };
        for (i, (source, handle)) in retained.iter().enumerate() {
            let entity = if i + 1 == retained.len() {
                entity
            } else {
                ecs.entity_mut(entity).clone_and_spawn()
            };
            ecs.entity_mut(entity).insert(Mesh3d(handle.clone()));
            if let Some((instance, source)) = instance.clone().zip(*source) {
                ecs.entity_mut(entity)
                    .insert(FixtureCaster(LightOwnerId(instance, source)));
            }
            if ecs
                .get::<MeshMaterial3d<AshfoxGlassMaterial>>(entity)
                .is_some()
            {
                bind::<AshfoxGlassMaterial>(
                    ecs,
                    entity,
                    generation,
                    owner,
                    &detail.pages,
                    detail.active,
                )?;
            } else {
                bind::<AshfoxWetMaterial>(
                    ecs,
                    entity,
                    generation,
                    owner,
                    &detail.pages,
                    detail.active,
                )?;
            }
        }
    }
    Ok(())
}
