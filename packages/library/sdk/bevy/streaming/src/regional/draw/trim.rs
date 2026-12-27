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
    app.add_plugins((
        MaterialPlugin::<Detail>::default(),
        MaterialPlugin::<Window>::default(),
    ));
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
