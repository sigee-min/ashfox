//! Keep the ordinary material and one shared primitive for all placements.
//! A carrier set selects a placement-local count of missing supports.
use super::voxel_material::ORDINAL;
use crate::regional::voxels::{Role, Section};
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWetMaterial};
use ashfox_voxel_core::{Anchor, Cell, Error, Pending, World as Live};
use bevy::{
    asset::uuid_handle,
    mesh::{Indices, MeshVertexBufferLayoutRef, VertexAttributeValues},
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::{
        render_resource::{
            AsBindGroup, Buffer, BufferDescriptor, BufferUsages, RenderPipelineDescriptor,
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
        let ordinal = layout.0.get_layout(&[ORDINAL.at_shader_location(9)])?;
        desc.vertex.buffers[0].attributes.extend(ordinal.attributes);
        Ok(())
    }
}

impl Section<'_> {
    /// Consume the decoded primitive once, keeping only the articulated parts
    /// and the exact final indices of non-cell details. No per-placement mesh.
    pub fn retained(
        &self,
        mut mesh: Mesh,
        role: Role,
        m: usize,
        p: usize,
    ) -> Result<Option<Mesh>, Error> {
        let ix = mesh.indices().ok_or(Error::Invalid)?;
        let mut owner = vec![0; ix.len()];
        self.trim.owners(role, (m, p), &mut owner)?;
        let vertices = mesh.count_vertices();
        let joints = match mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX) {
            Some(VertexAttributeValues::Uint16x4(values)) => Some(values),
            None => None,
            _ => return Err(Error::Invalid),
        };
        let mut indices = Vec::new();
        let mut ids = Vec::new();
        for (i, id) in ix.iter().enumerate() {
            if id >= vertices {
                return Err(Error::Length);
            }
            let moving = joints.is_some_and(|v| v[id][0] != 0);
            if moving && owner[i] != 0 {
                return Err(Error::Invalid);
            }
            if moving || owner[i] != 0 {
                indices.push(id as u32);
                ids.push(owner[i]);
            }
        }
        if indices.is_empty() {
            return Ok(None);
        }
        if !indices.len().is_multiple_of(3) {
            return Err(Error::Invalid);
        }
        mesh.insert_indices(Indices::U32(indices));
        mesh.duplicate_vertices();
        mesh.insert_attribute(ORDINAL, ids);
        Ok(Some(mesh))
    }
}

pub(super) struct DetailSet {
    pub(super) placement: u64,
    anchors: Vec<Anchor>,
    pages: [VisibilityPage; 2],
    counts: [Vec<[u8; 4]>; 2],
    active: usize,
}
impl DetailSet {
    pub(super) fn bind(
        device: &RenderDevice,
        world: &Live,
        section: &Section,
        placement: u64,
    ) -> Result<(Self, [VisibilityPage; 2]), Error> {
        let mut anchors = Vec::new();
        for &(at, id) in &section.trim.cells {
            let support = Cell(placement, at);
            let required = world.cell(support)?;
            if required == 0 {
                return Err(Error::Invalid);
            }
            anchors.push(Anchor {
                id: u64::from(id),
                support,
                required,
            });
        }
        let words = section.trim.sets as usize + 1;
        let size = words as u64 * 4;
        if size > device.limits().max_storage_buffer_binding_size {
            return Err(Error::Capacity);
        }
        let pages = std::array::from_fn(|_| VisibilityPage {
            data: device.create_buffer(&BufferDescriptor {
                label: Some("regional trim visibility"),
                size,
                usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
        });
        Ok((
            Self {
                placement,
                anchors,
                pages: pages.clone(),
                counts: std::array::from_fn(|_| vec![[0; 4]; words]),
                active: 0,
            },
            pages,
        ))
    }

    pub(super) fn stage(&mut self, queue: &RenderQueue, pending: &Pending) -> Option<(u64, usize)> {
        let mut changed = pending.anchors(&self.anchors).peekable();
        changed.peek()?;
        let next = self.active ^ 1;
        let [current, staged] = self.counts.get_disjoint_mut([self.active, next]).unwrap();
        // Each bank mirrors its own last upload, including refused revisions.
        // Carrier sets and their anchors are decoded in ascending id order.
        let write = |start: usize, words: &[[u8; 4]]| {
            queue.write_buffer(
                &self.pages[next].data,
                start as u64 * 4,
                words.as_flattened(),
            );
        };
        let mut start = 0;
        for (id, &word) in current.iter().enumerate() {
            let mut missing = u32::from_le_bytes(word);
            while let Some((_, show)) = changed.next_if(|&(set, _)| set == id as u64) {
                missing = if show { missing - 1 } else { missing + 1 };
            }
            let value = missing.to_le_bytes();
            if staged[id] == value {
                if start < id {
                    write(start, &staged[start..id]);
                }
                start = id + 1;
            } else {
                staged[id] = value;
            }
        }
        if start < staged.len() {
            write(start, &staged[start..]);
        }
        Some((self.placement, next))
    }
    pub(super) fn commit(&mut self, id: u64, slot: usize) {
        if self.placement == id {
            self.active = slot;
        }
    }
}

use crate::regional::{AshfoxRegionalState, world::OpenWorld};
use bevy::{
    gltf::{Gltf, GltfExtras, GltfMesh},
    world_serialization::{WorldInstance, WorldInstanceSpawner},
};

/// A model root awaiting the immutable primitive partition.
#[derive(Component)]
pub(super) struct Partition(pub u64, pub String, pub usize, pub Role);

#[derive(Component)]
struct Bound<M: Material> {
    generation: u64,
    owner: u64,
    pages: [Handle<M>; 2],
}

// Reloading a GLB can give it fresh Bevy asset IDs. Its verified primitive
// identity and ownership runs stay fixed for the lifetime of the generation.
pub(super) type Retained =
    std::collections::HashMap<(usize, Role, usize, usize), Option<Handle<Mesh>>>;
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
        if (bound.generation, bound.owner) == key {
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

fn partition(ecs: &mut World, open: &mut OpenWorld, root: Entity) -> Result<(), Error> {
    let Partition(generation, name, at, role) = ecs.get::<Partition>(root).unwrap();
    let (generation, at, role) = (*generation, *at, *role);
    let Some(live) = &open.voxels else {
        return Ok(());
    };
    let live = live.live.read().unwrap();
    let linked = live.borrow_linked();
    let Some((&owner, (_, _, section))) = linked.owners.iter().find(|(_, (_, n, _))| n == name)
    else {
        return Ok(());
    };
    let section = &linked.data.sections[*section];
    let picture = &mut open.picture;
    let pages = picture.pages.as_mut().ok_or(Error::Unavailable)?;
    let (banks, slot) = &pages.details[&owner];
    let file = picture
        .models
        .file(at, role == Role::Interior)
        .ok_or(Error::Unavailable)?;
    let gltf = ecs
        .resource::<Assets<Gltf>>()
        .get(file)
        .ok_or(Error::Unavailable)?;
    let meshes = ecs.resource::<Assets<GltfMesh>>();
    let mut ids = std::collections::HashMap::new();
    for handle in &gltf.meshes {
        let model = meshes.get(handle).ok_or(Error::Unavailable)?;
        if model.index == 0 {
            let extras = model.extras.as_ref().ok_or(Error::Invalid)?;
            let json: serde_json::Value =
                serde_json::from_str(&extras.value).map_err(|_| Error::Invalid)?;
            section.check_digest(role, &json)?;
        }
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
            .get::<GltfExtras>(entity)
            .is_some_and(|e| e.value.contains("window_backing"))
        {
            continue;
        }
        let key = mesh.id();
        let Some(&(m, p)) = ids.get(&key) else {
            continue;
        };
        let retained = match pages.retained.entry((at, role, m, p)) {
            std::collections::hash_map::Entry::Occupied(held) => held.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let mut shapes = ecs.resource_mut::<Assets<Mesh>>();
                let original = shapes.get(key).ok_or(Error::Unavailable)?.clone();
                entry.insert(
                    section
                        .retained(original, role, m, p)?
                        .map(|m| shapes.add(m)),
                )
            }
        };
        let Some(handle) = retained else {
            ecs.entity_mut(entity).remove::<Mesh3d>();
            continue;
        };
        ecs.entity_mut(entity).insert(Mesh3d(handle.clone()));
        if ecs
            .get::<MeshMaterial3d<AshfoxGlassMaterial>>(entity)
            .is_some()
        {
            bind::<AshfoxGlassMaterial>(ecs, entity, generation, owner, banks, *slot)?;
        } else {
            bind::<AshfoxWetMaterial>(ecs, entity, generation, owner, banks, *slot)?;
        }
    }
    Ok(())
}
pub(super) fn attach(ecs: &mut World) {
    let mut roots = ecs.query::<(Entity, &Partition, &WorldInstance)>();
    let spawner = ecs.resource::<WorldInstanceSpawner>();
    let ready = roots
        .iter(ecs)
        .filter(|(_, _, i)| spawner.instance_is_ready(***i))
        .map(|(e, p, _)| (e, p.0))
        .collect::<Vec<_>>();
    if ready.is_empty() {
        return;
    }
    ecs.resource_scope(|ecs, mut state: Mut<AshfoxRegionalState>| {
        let state = &mut *state;
        for (entity, generation) in ready {
            if let Some(open) = state
                .open
                .iter_mut()
                .chain(&mut state.next)
                .find(|o| o.base.generation == generation)
                && let Err(e) = partition(ecs, open, entity)
            {
                open.failure = Some(format!("voxel partition {entity:?}: {e:?}"));
                ecs.entity_mut(entity).insert(Visibility::Hidden);
            }
            ecs.entity_mut(entity).remove::<Partition>();
        }
    });
}
