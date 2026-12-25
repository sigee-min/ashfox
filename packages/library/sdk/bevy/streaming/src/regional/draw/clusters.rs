//! A ready tile holds GPU assets. Only shown tiles have draw entities. Each native
//! mesh instance addresses a block of rows with the same surface and parent joint.
//! Bevy batches blocks, culls their bounds and keeps the previous joint transforms.
use super::cluster_shape::{CLUSTER, Shape, Surface};
use super::models::{Models, Raising};
use ashfox_bevy_foundation::regional::TileKey;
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
    #[storage(108, read_only)]
    rows: Handle<ShaderBuffer>,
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
            "VERTEX_UVS_B",
            "VERTEX_COLORS",
            "ASHFOX_INSTANCE_FACTORS",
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
    rows: Option<Handle<ShaderBuffer>>,
    materials: HashMap<Surface, Handle<ClusterMaterial>>,
    free: Vec<usize>,
    count: u32,
    tiles: HashMap<TileKey, TileRows>,
    shapes: HashMap<usize, Shape>,
}

fn material(
    surface: Surface,
    arrays: &AshfoxLayerArrays,
    corners: Handle<ShaderBuffer>,
    rows: Handle<ShaderBuffer>,
) -> ClusterMaterial {
    let cutoff = f32::from_bits(surface.cutoff);
    let base = StandardMaterial {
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
        extension: ClusterExtension { corners, rows },
    }
}

impl Clusters {
    pub fn add(
        &mut self,
        at: usize,
        mut shape: Shape,
        assets: &mut ClusterAssets,
        meshes: &mut Assets<Mesh>,
    ) {
        self.mesh.get_or_insert_with(|| {
            let vertices: Vec<_> = (0..CLUSTER * BLOCK).map(|i| [i as f32, 0., 0.]).collect();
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
        }
        self.count += shape.corners.len() as u32;
        shape.corners = Vec::new();
        self.shapes.insert(at, shape);
    }
    pub fn contains(&self, at: usize) -> bool {
        self.shapes.contains_key(&at)
    }
    pub fn release(&mut self, key: &TileKey) {
        if let Some(tile) = self.tiles.remove(key) {
            self.free.extend(tile.blocks);
        }
    }
    pub fn hide(&mut self, key: &TileKey, commands: &mut Commands) {
        if let Some(tile) = self.tiles.get_mut(key)
            && let Some(root) = tile.shown.take()
        {
            self.free.append(&mut tile.blocks);
            commands.entity(root).despawn();
        }
    }
    pub fn show(
        &mut self,
        key: &TileKey,
        commands: &mut Commands,
        models: &Models,
        buffers: &mut Assets<ShaderBuffer>,
    ) {
        let Some(tile) = self.tiles.get_mut(key) else {
            return;
        };
        let parent = commands
            .spawn((
                Transform::IDENTITY,
                Visibility::Inherited,
                ChildOf(tile.root),
            ))
            .id();
        tile.shown = Some(parent);
        let mut bones = Vec::new();
        for (at, place, id) in &tile.moving {
            let mut root = commands.spawn((*place, Visibility::Inherited, ChildOf(parent)));
            if let Some(id) = id {
                models.play(*at, &mut root, id, 0);
            }
            let root = root.id();
            bones.push(self.shapes[at].rig.spawn(root, commands));
        }
        let mut rows = buffers.get_mut(self.rows.as_ref().unwrap()).unwrap();
        for part in &tile.draws {
            let offset = self.free.pop().unwrap_or_else(|| {
                let start = rows.cast_slice::<Slot>().unwrap().len();
                rows.extend_from_slice(&[[[0f32; 4]; 2]; BLOCK]);
                start
            });
            tile.blocks.push(offset);
            rows.cast_slice_mut::<Slot>().unwrap()[offset..offset + part.slots.len()]
                .copy_from_slice(&part.slots);
            // The low five bits encode the last row in this block.
            let tag = ((offset as u32) << 5) | (part.slots.len() as u32 - 1);
            let at = part.driver.map_or(parent, |(i, d)| bones[i][&d]);
            let mut entity = commands.spawn((
                Mesh3d(self.mesh.clone().unwrap()),
                MeshMaterial3d(part.material.clone()),
                MeshTag::new(tag),
                bevy::camera::visibility::NoAutoAabb,
                part.bounds,
                ChildOf(at),
            ));
            if !part.shadow {
                entity.insert(NotShadowCaster);
            }
        }
    }

    pub fn prepare(
        &mut self,
        key: TileKey,
        tile: &mut Raising,
        assets: &mut ClusterAssets,
        trees: Option<&AshfoxLayerArrays>,
    ) {
        let mut groups = Groups::default();
        tile.wanted.retain_mut(|(at, place, id)| {
            let Some(shape) = self.shapes.get(at) else {
                return true;
            };
            groups.add(*at, shape, *place, id.take());
            false
        });
        tile.plants.retain(|(at, places)| {
            let Some(shape) = self.shapes.get(at) else {
                return true;
            };
            for place in places {
                groups.add(*at, shape, *place, None);
            }
            false
        });
        if groups.rows.is_empty() {
            return;
        }

        let mut draws = Vec::new();
        let rows = self.rows.get_or_insert_with(|| {
            self.free.push(0);
            assets.buffers.add(ShaderBuffer::new(
                vec![[[0f32; 4]; 2]; BLOCK],
                RenderAssetUsages::default(),
            ))
        });
        for ((surface, shadow, driver), entries) in groups.rows {
            let handle = self.materials.entry(surface).or_insert_with(|| {
                let arrays = surface.page.map(|i| &self.pages[i]).or(trees).unwrap();
                assets.materials.add(material(
                    surface,
                    arrays,
                    self.corners.clone().unwrap(),
                    rows.clone(),
                ))
            });
            tile.assets.materials.push(handle.id().untyped());
            for block in entries.chunks(BLOCK) {
                let mut slots = Vec::with_capacity(block.len());
                let mut min = Vec3::splat(f32::INFINITY);
                let mut max = Vec3::splat(f32::NEG_INFINITY);
                for &(place, row) in block {
                    let axis = place.rotation * Vec3::X;
                    let center = place.transform_point(row.bounds.center.into());
                    let half =
                        Mat3::from_quat(place.rotation).abs() * Vec3::from(row.bounds.half_extents);
                    min = min.min(center - half);
                    max = max.max(center + half);
                    slots.push([
                        place.translation.extend(f32::from_bits(row.tag)).to_array(),
                        [axis.x, axis.z, 0., 0.],
                    ]);
                }
                draws.push(Draw {
                    driver,
                    slots,
                    material: handle.clone(),
                    bounds: Aabb::from_min_max(min, max),
                    shadow,
                });
            }
        }
        tile.assets.meshes.push(self.mesh.as_ref().unwrap().id());
        self.tiles.insert(
            key,
            TileRows {
                root: tile.root,
                shown: None,
                blocks: Vec::new(),
                draws,
                moving: groups.moving,
            },
        );
    }
}

const BLOCK: usize = 32;
type Slot = [[f32; 4]; 2];
type Driver = Option<(usize, usize)>;
struct Draw {
    driver: Driver,
    slots: Vec<Slot>,
    material: Handle<ClusterMaterial>,
    bounds: Aabb,
    shadow: bool,
}
type Moving = Vec<(usize, Transform, Option<String>)>;
struct TileRows {
    root: Entity,
    shown: Option<Entity>,
    blocks: Vec<usize>,
    draws: Vec<Draw>,
    moving: Moving,
}
type Entries<'a> = Vec<(Transform, &'a super::cluster_shape::Row)>;
#[derive(Default)]
struct Groups<'a> {
    moving: Moving,
    rows: HashMap<(Surface, bool, Driver), Entries<'a>>,
}
impl<'a> Groups<'a> {
    fn add(&mut self, at: usize, shape: &'a Shape, place: Transform, id: Option<String>) {
        let index = self.moving.len();
        if shape.rows.iter().any(|r| r.driver.is_some()) {
            self.moving.push((at, place, id));
        }
        for row in &shape.rows {
            let driver = row.driver.map(|d| (index, d));
            self.rows
                .entry((row.surface, row.shadow, driver))
                .or_default()
                .push((
                    if driver.is_some() {
                        Transform::IDENTITY
                    } else {
                        place
                    },
                    row,
                ));
        }
    }
}
