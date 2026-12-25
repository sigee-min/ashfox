//! One native mesh, one material per compatible page and state. A tag addresses
//! 48 corners. Bevy owns per-view batching, culling and previous transforms.
use super::cluster_shape::{CLUSTER, Shape, Surface};
use super::ready::Waiting;
use ashfox_bevy_look::{
    layers::AshfoxLayerArrays,
    wet_material::{AshfoxLayerParams, AshfoxWetExtension, AshfoxWetMaterial},
};
use bevy::{
    asset::{RenderAssetUsages, uuid_handle},
    camera::primitives::Aabb,
    ecs::system::SystemParam,
    light::NotShadowCaster,
    mesh::{MeshTag, MeshVertexBufferLayoutRef, PrimitiveTopology},
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::{
        erased_render_asset::ErasedRenderAssetPlugin,
        render_resource::{AsBindGroup, RenderPipelineDescriptor, SpecializedMeshPipelineError},
        storage::ShaderBuffer,
    },
    shader::ShaderRef,
};
use std::collections::HashMap;

const SHADER: Handle<Shader> = uuid_handle!("bc9982c1-d423-48c9-bfb1-f797103eda26");

pub(super) fn install(app: &mut App) {
    let source = Shader::from_wesl(
        include_str!("cluster_vertex.wgsl"),
        "ashfox_regional_cluster.wesl",
    );
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(SHADER.id(), source)
        .unwrap();
    Plugin::build(&MaterialPlugin::<ClusterMaterial>::default(), app);
    Plugin::finish(
        &ErasedRenderAssetPlugin::<MeshMaterial3d<ClusterMaterial>>::default(),
        app,
    );
}

#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
pub(super) struct ClusterExtension {
    #[storage(107, read_only)]
    corners: Handle<ShaderBuffer>,
}
pub(super) type ClusterMaterial = ExtendedMaterial<AshfoxWetMaterial, ClusterExtension>;

impl MaterialExtension for ClusterExtension {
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
        descriptor: &mut RenderPipelineDescriptor,
        layout: &MeshVertexBufferLayoutRef,
        _: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        descriptor.vertex.buffers = vec![
            layout
                .0
                .get_layout(&[Mesh::ATTRIBUTE_POSITION.at_shader_location(0)])?,
        ];
        for flag in [
            "VERTEX_NORMALS",
            "VERTEX_TANGENTS",
            "VERTEX_UVS",
            "VERTEX_UVS_A",
            "VERTEX_COLORS",
        ] {
            descriptor.vertex.shader_defs.push(flag.into());
            if let Some(f) = &mut descriptor.fragment {
                f.shader_defs.push(flag.into())
            }
        }
        Ok(())
    }
}

#[derive(SystemParam)]
pub(super) struct ClusterAssets<'w> {
    buffers: ResMut<'w, Assets<ShaderBuffer>>,
    materials: ResMut<'w, Assets<ClusterMaterial>>,
}

#[derive(Default)]
pub(super) struct Clusters {
    pub pages: Vec<AshfoxLayerArrays>,
    mesh: Option<Handle<Mesh>>,
    corners: Option<Handle<ShaderBuffer>>,
    count: u32,
    materials: HashMap<Surface, Handle<ClusterMaterial>>,
    shapes: HashMap<usize, Shape>,
}

fn material(
    surface: Surface,
    arrays: &AshfoxLayerArrays,
    corners: Handle<ShaderBuffer>,
) -> ClusterMaterial {
    let glow = surface.glow.map(f32::from_bits);
    let [r, g, b] = glow;
    let cutoff = f32::from_bits(surface.cutoff);
    let base = StandardMaterial {
        metallic: f32::from_bits(surface.metal),
        perceptual_roughness: f32::from_bits(surface.rough),
        emissive: LinearRgba::rgb(r, g, b),
        double_sided: surface.two_sided,
        cull_mode: if surface.two_sided {
            None
        } else {
            Some(bevy::render::render_resource::Face::Back)
        },
        alpha_mode: if cutoff > 0. {
            AlphaMode::Mask(cutoff)
        } else {
            AlphaMode::Opaque
        },
        ..default()
    };
    let extension = AshfoxWetExtension {
        layer_base: Some(arrays.base.clone()),
        layer_mr: Some(arrays.mr.clone()),
        layer_normal: Some(arrays.normal.clone()),
        layers: AshfoxLayerParams {
            uv_scale: arrays.uv_scale,
            glow_from: arrays.glow_from,
            glow_gain: 1.,
            dry: arrays.dry,
            ..default()
        },
        ..default()
    };
    ExtendedMaterial {
        base: ExtendedMaterial { base, extension },
        extension: ClusterExtension { corners },
    }
}

struct Part {
    parent: Entity,
    place: Transform,
    mesh: Handle<Mesh>,
    material: Handle<ClusterMaterial>,
}
impl Part {
    fn draw(&self, commands: &mut Commands, tag: u32, bounds: Aabb, shadow: bool) {
        let mut row = commands.spawn((
            Mesh3d(self.mesh.clone()),
            MeshMaterial3d(self.material.clone()),
            MeshTag::new(tag),
            bounds,
            self.place,
            ChildOf(self.parent),
        ));
        if !shadow {
            row.insert(NotShadowCaster);
        }
    }
}

impl Clusters {
    pub fn add(
        &mut self,
        at: usize,
        mut shape: Shape,
        assets: &mut ClusterAssets,
        meshes: &mut Assets<Mesh>,
        trees: Option<&AshfoxLayerArrays>,
    ) {
        self.mesh.get_or_insert_with(|| {
            let vertices: Vec<_> = (0..CLUSTER).map(|i| [i as f32, 0., 0.]).collect();
            meshes.add(
                Mesh::new(
                    PrimitiveTopology::TriangleList,
                    RenderAssetUsages::RENDER_WORLD,
                )
                .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vertices),
            )
        });
        let handle = self
            .corners
            .get_or_insert_with(|| assets.buffers.add(ShaderBuffer::default()));
        let mut buffer = assets.buffers.get_mut(&*handle).unwrap();
        buffer.extend_from_slice(&shape.corners);
        for row in &mut shape.rows {
            row.tag += self.count;
            self.materials.entry(row.surface).or_insert_with(|| {
                let arrays = row.surface.page.map(|i| &self.pages[i]).or(trees).unwrap();
                assets
                    .materials
                    .add(material(row.surface, arrays, handle.clone()))
            });
        }
        self.count += shape.corners.len() as u32;
        shape.corners = Vec::new();
        self.shapes.insert(at, shape);
    }
    pub fn contains(&self, at: usize) -> bool {
        self.shapes.contains_key(&at)
    }
    pub fn place(
        &self,
        at: usize,
        root: Entity,
        place: Transform,
        commands: &mut Commands,
        waiting: &mut Waiting,
    ) -> bool {
        let Some(shape) = self.shapes.get(&at) else {
            return false;
        };
        let mesh = self.mesh.as_ref().unwrap();
        waiting.meshes.push(mesh.id());
        let drivers = shape.rig.spawn(root, commands);
        for row in &shape.rows {
            let material = &self.materials[&row.surface];
            let (parent, place) = row
                .driver
                .map_or((root, place), |d| (drivers[&d], Transform::IDENTITY));
            Part {
                parent,
                place,
                mesh: mesh.clone(),
                material: material.clone(),
            }
            .draw(commands, row.tag, row.bounds, row.shadow);
            waiting.materials.push(material.id().untyped());
        }
        true
    }
}
