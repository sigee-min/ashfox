//! All passes use the same integer vertex stream and the native surface fragment.
use super::material::RegionalTerrainMaterial;
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWetMaterial};
use bevy::{
    asset::{RenderAssetUsages, uuid_handle},
    mesh::{Indices, MeshVertexAttribute, MeshVertexBufferLayoutRef, PrimitiveTopology},
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::render_resource::{
        AsBindGroup, Buffer, RenderPipelineDescriptor, SpecializedMeshPipelineError, VertexFormat,
    },
    shader::ShaderRef,
};

const SHADER: Handle<Shader> = uuid_handle!("d83b05bf-0865-4f1a-8ee5-c0c07b51ef58");
pub(super) const ORDINAL: MeshVertexAttribute =
    MeshVertexAttribute::new("Quad", 168028, VertexFormat::Uint32);

/// Surface inputs for the shared packed vertex stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Shading {
    /// Terrain layer with shore and sky samples.
    Ground,
    /// Wet block layer with terrain corner lighting.
    Block,
    /// Glass tint with terrain corner lighting.
    Pane,
    /// Structure-local lighting and glass.
    Shell,
}
#[derive(Asset, AsBindGroup, TypePath, Clone, Debug)]
#[bind_group_data(Shading)]
/// Native storage and shader variant shared by one draw group.
pub struct Pages {
    #[storage(109, read_only, buffer, visibility(vertex, fragment))]
    /// Buffer owned by the resident arena.
    pub data: Buffer,
    /// Lighting layout and native surface inputs.
    pub shading: Shading,
}
impl From<&Pages> for Shading {
    fn from(p: &Pages) -> Self {
        p.shading
    }
}
/// Opaque or alpha-tested surfaces with the native room and wetness model.
pub type Shell = ExtendedMaterial<AshfoxWetMaterial, Pages>;
/// Half-tick terrain using the same layer arrays as the static surface.
pub type Ground = ExtendedMaterial<RegionalTerrainMaterial, Pages>;
/// Transmitting panes with the native glass model.
pub type Pane = ExtendedMaterial<AshfoxGlassMaterial, Pages>;

pub(super) fn register<M: Material>(app: &mut App)
where
    M::Data: Eq + std::hash::Hash + Clone,
{
    use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
    Plugin::build(&MaterialPlugin::<M>::default(), app);
    Plugin::finish(
        &ErasedRenderAssetPlugin::<MeshMaterial3d<M>>::default(),
        app,
    );
}
/// Register the native draw materials during regional plugin setup.
pub fn install(app: &mut App) {
    app.add_systems(Last, select_faces);
    super::trim::install(app);
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(
            SHADER.id(),
            Shader::from_wesl(include_str!("voxel.wgsl"), "ashfox_voxel.wesl"),
        )
        .unwrap();
    super::voxel_material::register::<Shell>(app);
    super::voxel_material::register::<Ground>(app);
    super::voxel_material::register::<Pane>(app);
}

impl MaterialExtension for Pages {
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
        key: MaterialExtensionKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        desc.vertex.buffers = vec![layout.0.get_layout(&[ORDINAL.at_shader_location(0)])?];
        for flag in [
            "VERTEX_POSITIONS",
            "VERTEX_NORMALS",
            "VERTEX_UVS",
            "VERTEX_UVS_A",
            "VERTEX_UVS_B",
            "VERTEX_COLORS",
            "VERTEX_TANGENTS",
        ] {
            desc.vertex.shader_defs.push(flag.into());
            if let Some(f) = &mut desc.fragment {
                f.shader_defs.push(flag.into())
            }
        }
        let mode = key.bind_group_data;
        if mode != Shading::Shell {
            desc.vertex.shader_defs.push("ASHFOX_CORNERS".into());
        }
        if mode == Shading::Ground {
            desc.vertex.shader_defs.push("ASHFOX_GROUND".into());
        }
        if matches!(mode, Shading::Shell | Shading::Pane)
            && let Some(fragment) = &mut desc.fragment
        {
            fragment.shader_defs.push("ASHFOX_VOXEL_PAGES".into());
        }
        Ok(())
    }
}

/// Shared by every brick in the bucket. The shader collapses its unused tail.
fn mesh(quads: u32) -> Mesh {
    indexed(0..quads)
}
fn indexed(rows: impl ExactSizeIterator<Item = u32>) -> Mesh {
    let quads = rows.len() as u32;
    let ordinals: Vec<_> = rows.flat_map(|i| [i; 4]).collect();
    let indices = (0..quads)
        .map(|i| 4 * i)
        .flat_map(|i| [i, i + 1, i + 2, i, i + 2, i + 3])
        .collect();
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(ORDINAL, ordinals)
    .with_inserted_indices(Indices::U32(indices))
}

use super::voxel::{Draw, GLASS};
use ashfox_voxel_core::{Error, Tile};
use bevy::{
    camera::{primitives::Aabb, visibility::NoAutoAabb},
    math::DVec3,
};

// The shader rotates positions within the brick before applying its transform.
#[derive(Component)]
struct FacePlane {
    normal: Vec3,
    minimum: f32,
}

#[derive(Component)]
struct CasterRange;

impl FacePlane {
    fn new(group: usize, yaw: u8) -> Self {
        let mut normal = Vec3::AXES[group % 6 / 2];
        if group.is_multiple_of(2) {
            normal = -normal;
        }
        for _ in 0..yaw {
            normal = Vec3::new(-normal.z, normal.y, normal.x);
        }
        Self {
            normal,
            minimum: if group.is_multiple_of(2) { -16. } else { 0. },
        }
    }
}

// The native visibility and occlusion policies see one mesh per material.
// Expand camera ranges only after PostUpdate, leaving the light lists intact.
fn select_faces(
    mut views: Query<(
        &GlobalTransform,
        &Projection,
        &mut bevy::camera::visibility::VisibleEntities,
        Has<ashfox_bevy_foundation::FloatingOriginObserver>,
    )>,
    primary: super::visibility::Primary,
    spans: Query<(&GlobalTransform, &FacePlane)>,
    casters: Query<(), With<CasterRange>>,
) {
    let class = std::any::TypeId::of::<FacePlane>();
    for (camera, projection, mut visible, observer) in &mut views {
        let mesh = std::any::TypeId::of::<Mesh3d>();
        let [Some(meshes), Some(faces)] = visible.entities.get_disjoint_mut([&mesh, &class]) else {
            continue;
        };
        if faces.is_empty() {
            continue;
        }
        let room = observer
            .then(|| primary.room_view(camera, projection))
            .flatten();
        meshes.retain(|&id| !casters.contains(id));
        meshes.extend(faces.drain(..).filter(|&id| {
            let Ok((transform, plane)) = spans.get(id) else {
                return false;
            };
            let local = transform.affine().inverse();
            let distance = match projection {
                Projection::Perspective(_) => {
                    plane
                        .normal
                        .dot(local.transform_point3(camera.translation()))
                        - plane.minimum
                }
                Projection::Orthographic(_) => {
                    plane.normal.dot(local.transform_vector3(*camera.back()))
                }
                _ => return true,
            };
            !distance.is_finite() || distance >= -32. * f32::EPSILON
        }));
        if let Some(view) = room {
            primary.clip(&view, meshes);
        }
        // Bevy diffs sorted visible entity lists during extraction.
        meshes.sort_unstable();
    }
}

/// One native indexed mesh per size class, irrespective of the placement,
/// palette and generation. Only terrain and glass keep full brick bounds.
pub struct Buckets(Vec<Handle<Mesh>>);
impl Buckets {
    /// Share one indexed mesh for each power-of-two quad count.
    pub fn new(meshes: &mut Assets<Mesh>, quads: usize) -> Result<Self, Error> {
        let max = u32::try_from(quads).map_err(|_| Error::Capacity)?;
        if max == 0 || max > u32::MAX / 6 {
            return Err(Error::Capacity);
        }
        Ok(Self(
            (0..=max.next_power_of_two().ilog2())
                .map(|i| meshes.add(mesh((1 << i).min(max))))
                .collect(),
        ))
    }

    fn select(&self, count: u32) -> Mesh3d {
        Mesh3d(self.0[count.next_power_of_two().ilog2() as usize].clone())
    }

    /// Create a culled draw for a tile and material group, hidden when empty.
    pub fn spawn<M: Material>(
        &self,
        world: &mut World,
        material: Handle<M>,
        tile: &Tile,
        draw: Draw,
        group: usize,
        meters: f64,
    ) -> Result<Entity, Error> {
        let [x, y, z] = tile.placement.world_cell(tile.key.map(|k| k * 16))?;
        // world_cell maps the minimum cell corner. Recover the rotated
        // vertex origin, then keep the exact signed basis in the shader.
        let yaw = tile.placement.yaw();
        let sx = matches!(yaw, 1 | 2);
        let sz = matches!(yaw, 2 | 3);
        let at = DVec3::new(
            f64::from(x) + u8::from(sx) as f64,
            f64::from(y) * 0.5,
            f64::from(z) + u8::from(sz) as f64,
        ) * meters;
        let anchor = world
            .get_resource::<ashfox_bevy_foundation::OriginAnchor>()
            .map(|o| o.cell)
            .unwrap_or_default();
        let (cell, local, mut transform) =
            super::spawn::place(at, world.resource(), anchor).ok_or(Error::Coordinate)?;
        transform.scale = Vec3::splat(meters as f32);
        let min = Vec3::new(if sx { -16. } else { 0. }, 0., if sz { -16. } else { 0. });
        let count = draw.counts[group];
        let id = world
            .spawn((
                cell,
                local,
                ashfox_bevy_foundation::FloatingOriginRoot,
                transform,
                self.select(count),
                MeshMaterial3d(material),
                draw.tag(group),
                NoAutoAabb,
                draw.bounds(group)
                    .unwrap_or_else(|| Aabb::from_min_max(min, min + Vec3::splat(16.))),
                if count == 0 {
                    Visibility::Hidden
                } else {
                    Visibility::Inherited
                },
            ))
            .id();
        if group < GLASS {
            let mut classes = world
                .get_mut::<bevy::camera::visibility::VisibilityClass>(id)
                .unwrap();
            classes.clear();
            classes.push(std::any::TypeId::of::<FacePlane>());
            world
                .entity_mut(id)
                .insert((FacePlane::new(group, yaw), bevy::light::NotShadowCaster));
        } else if group == GLASS {
            world.entity_mut(id).insert(bevy::light::NotShadowCaster);
        } else {
            world.entity_mut(id).insert(CasterRange);
        }
        Ok(id)
    }
    /// Switch the mesh size, tag and visibility after a successful commit.
    pub fn update(&self, world: &mut World, entity: Entity, draw: Draw, group: usize) {
        let count = draw.counts[group];
        let mut row = world.entity_mut(entity);
        *row.get_mut::<bevy::mesh::MeshTag>().unwrap() = draw.tag(group);
        if let Some(bounds) = draw.bounds(group) {
            row.get_mut::<Aabb>().unwrap().set_if_neq(bounds);
        }
        row.get_mut::<Mesh3d>()
            .unwrap()
            .set_if_neq(self.select(count));
        row.get_mut::<Visibility>()
            .unwrap()
            .set_if_neq(if count == 0 {
                Visibility::Hidden
            } else {
                Visibility::Inherited
            });
    }
}

use ashfox_bevy_look::impact_lights::{FixtureCaster, LightInstance, LightOwnerId};
use ashfox_voxel_core::{Geometry, quad_owner};

pub(super) struct ShellCasters {
    pub instance: LightInstance,
    pub cells: Vec<(ashfox_voxel_core::Cell, u16, usize)>,
    pub groups: [Vec<(Option<usize>, Handle<Mesh>)>; 2],
}

impl ShellCasters {
    pub fn rebuild(
        &self,
        meshes: &mut Assets<Mesh>,
        (_, quads, ends): Geometry,
        snapshot: &ashfox_voxel_core::Snapshot,
    ) -> [Vec<(Option<usize>, Handle<Mesh>)>; 2] {
        let cells: Vec<_> = self
            .cells
            .iter()
            .filter_map(|&(cell, base, source)| {
                (snapshot.cell(cell) == Ok(base))
                    .then_some((cell.1.map(|k| k.rem_euclid(16) as u32), source))
            })
            .collect();
        let mut start = 0;
        [ends[5], ends[11]].map(|end| {
            let first = start;
            start = end as usize;
            let mut groups = std::collections::BTreeMap::<_, Vec<u32>>::new();
            for i in first..start {
                let owner = quad_owner(quads, i).expect("verified shell geometry");
                split_face(&mut groups, (i - first) as u32, owner, &cells);
            }
            if groups.keys().all(Option::is_none) {
                return Vec::new();
            }
            groups
                .into_iter()
                .map(|(source, rows)| (source, meshes.add(indexed(rows.into_iter()))))
                .collect()
        })
    }

    pub fn bind(
        &self,
        ecs: &mut World,
        root: Entity,
        slot: usize,
        material: Handle<Shell>,
        draw: Draw,
        group: usize,
    ) {
        for (i, (source, handle)) in self.groups[slot].iter().enumerate() {
            let id = if i == 0 {
                root
            } else {
                ecs.spawn((
                    ChildOf(root),
                    MeshMaterial3d(material.clone()),
                    draw.tag(group),
                    NoAutoAabb,
                    draw.bounds(group).unwrap(),
                    CasterRange,
                ))
                .id()
            };
            ecs.entity_mut(id).insert(Mesh3d(handle.clone()));
            if let Some(source) = source {
                ecs.entity_mut(id)
                    .insert(FixtureCaster(LightOwnerId(self.instance.clone(), *source)));
            }
        }
    }
}

// The validated 10-bit ranks address exactly 16 cells. Split only a touched
// greedy face, keeping every other ordinal identical to its shared bucket.
fn split_face(
    groups: &mut std::collections::BTreeMap<Option<usize>, Vec<u32>>,
    ordinal: u32,
    [lo, hi]: [u32; 2],
    cells: &[([u32; 3], usize)],
) {
    const {
        assert!(crate::regional::voxels::BUDGET.quads <= 1 << 21);
    }
    let axis = (lo >> 30) as usize;
    let u = if axis == 0 { 2 } else { 0 };
    let v = 3 - axis - u;
    let low = [lo, lo >> 10, lo >> 20].map(|r| r & 1023);
    let x = low[u] / 64..=(low[u] + (hi & 1023)) / 64;
    let y = low[v] / 64..=(low[v] + ((hi >> 10) & 1023)) / 64;
    let mut at = low.map(|r| r / 64);
    if !cells
        .iter()
        .any(|(p, _)| p[axis] == at[axis] && x.contains(&p[u]) && y.contains(&p[v]))
    {
        groups.entry(None).or_default().push(ordinal);
        return;
    }
    let whole = x.start() == x.end() && y.start() == y.end();
    for j in y {
        at[v] = j;
        for i in x.clone() {
            at[u] = i;
            let source = cells.iter().find(|(p, _)| *p == at).map(|c| c.1);
            let clip = if whole {
                0
            } else {
                (1 << 31) | (j << 26) | (i << 21)
            };
            groups.entry(source).or_default().push(ordinal | clip);
        }
    }
}
