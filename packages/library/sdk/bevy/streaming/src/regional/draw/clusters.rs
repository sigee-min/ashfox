//! Static placements share native instances by surface and shadow policy.
//! Only joint-driven parts need entities attached to a moving hierarchy.
use super::cluster_shape::{CLUSTER, Shape, Surface};
use super::models::{Models, Placement, Raising};
use super::{
    ready::Changes,
    spawn::{Origin, place},
};
use ashfox_bevy_foundation::{FloatingOriginRoot, GridCell, normalize_cell_local};
use ashfox_bevy_look::{
    impact_lights::{FixtureCaster, LightInstance, LightOwnerId},
    layers::AshfoxLayerArrays,
    wet_material::{AshfoxLayerParams, AshfoxWetExtension, AshfoxWetMaterial},
};
use bevy::math::DVec3;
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
use std::{
    ops::Range,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

const SHADER: Handle<Shader> = uuid_handle!("bc9982c1-d423-48c9-bfb1-f797103eda26");

pub(super) fn install(app: &mut App) {
    let source = Shader::from_wesl(
        ashfox_bevy_look::wet_material::flora_vertex_shader(include_str!("cluster_vertex.wgsl")),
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
    pub changes: Res<'w, Changes>,
    pub time: Res<'w, Time>,
    pub origin: Origin<'w>,
    buffers: ResMut<'w, Assets<ShaderBuffer>>,
    materials: ResMut<'w, Assets<ClusterMaterial>>,
}

#[derive(Default)]
pub(super) struct Clusters {
    pub pages: Vec<AshfoxLayerArrays>,
    mesh: Option<Handle<Mesh>>,
    shadow_mesh: Option<Handle<Mesh>>,
    corners: Option<Handle<ShaderBuffer>>,
    rows: Option<Handle<ShaderBuffer>>,
    materials: HashMap<Surface, Handle<ClusterMaterial>>,
    blocks: Vec<Block>,
    retired: Vec<(Span, Arc<AtomicBool>)>,
    count: u32,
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
        alpha_mode: if surface.blend {
            AlphaMode::Blend
        } else if cutoff > 0. {
            AlphaMode::Mask(cutoff)
        } else {
            AlphaMode::Opaque
        },
        ..default()
    };
    let extension = AshfoxWetExtension {
        physical: arrays.physical,
        layer_base: Some(arrays.base.clone()),
        layer_mr: Some(arrays.mr.clone()),
        layer_normal: Some(arrays.normal.clone()),
        layers: AshfoxLayerParams {
            uv_scale: arrays.uv_scale,
            glow_from: arrays.glow_from,
            glow_gain: 1.,
            emission_gain: f32::from_bits(surface.emission),
            flora: surface.flora.map(f32::from_bits).into(),
            surfaces: arrays.surfaces,
            ..default()
        },
        ..default()
    };
    ExtendedMaterial {
        base: ExtendedMaterial { base, extension },
        extension: ClusterExtension { corners, rows },
    }
}

pub(super) type CellBatches = std::collections::BTreeMap<usize, Vec<[i32; 4]>>;

pub(super) enum Submission<'a> {
    Tile(&'a mut Raising),
    Cells(Entity, &'a CellBatches, f64, &'a super::interiors::Motions),
}

impl Clusters {
    pub fn add(
        &mut self,
        at: usize,
        mut shape: Shape,
        assets: &mut ClusterAssets,
        meshes: &mut Assets<Mesh>,
    ) {
        // These are only invocation ordinals. Both passes read the same indexed
        // corners and instance rows from the material storage buffers.
        for (handle, count) in [
            (&mut self.mesh, BLOCK),
            (&mut self.shadow_mesh, SHADOW_ROWS),
        ] {
            handle.get_or_insert_with(|| {
                let vertices: Vec<_> = (0..CLUSTER * count).map(|i| [i as f32, 0., 0.]).collect();
                meshes.add(
                    Mesh::new(
                        PrimitiveTopology::TriangleList,
                        RenderAssetUsages::RENDER_WORLD,
                    )
                    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, vertices)
                    .with_inserted_indices(bevy::mesh::Indices::U16(
                        (0..(CLUSTER * count) as u16)
                            .step_by(4)
                            .flat_map(|i| [i, i + 1, i + 2, i, i + 2, i + 3])
                            .collect(),
                    )),
                )
            });
        }
        let bytes = shape
            .corners
            .into_iter()
            .flatten()
            .flatten()
            .flat_map(f32::to_ne_bytes)
            .collect::<Vec<u8>>();
        let count = bytes.len() / 64;
        let handle = storage(
            &mut self.corners,
            assets,
            (self.count as u64) * 64 + bytes.len() as u64,
        );
        assets
            .changes
            .storage(&handle, u64::from(self.count) * 64, bytes);
        for row in &mut shape.rows {
            row.tag += self.count;
        }
        self.count += count as u32;
        shape.corners = Vec::new();
        self.shapes.insert(at, shape);
    }
    pub fn contains(&self, at: usize) -> bool {
        self.shapes.contains_key(&at)
    }
    pub fn clear(self, commands: &mut Commands) {
        for block in self.blocks {
            if let Some(entity) = block.entity {
                commands.entity(entity).try_despawn();
            }
        }
    }

    pub(super) fn animate(
        &self,
        tile: &mut TileRows,
        motions: &super::interiors::Motions,
        changes: &Changes,
    ) {
        tile.animated
            .retain(|&(cell, part, base, offset, tag, header)| {
                let Some(m) = motions.get(&cell) else {
                    return false;
                };
                let place = base.mul_transform(m.parts[part]);
                let q = place.rotation;
                let turn = q.xyz() * (q.w.signum() / (1. + q.w.abs()));
                let slot = [
                    place.translation.extend(f32::from_bits(tag)).to_array(),
                    turn.extend(f32::from_bits(header)).to_array(),
                ];
                changes.storage(
                    self.rows.as_ref().unwrap(),
                    offset,
                    slot.into_iter()
                        .flatten()
                        .flat_map(f32::to_ne_bytes)
                        .collect(),
                );
                !m.finished()
            });
    }
    pub fn release(&mut self, tile: Option<TileRows>, changes: &Changes, commands: &mut Commands) {
        let Some(tile) = tile else {
            return;
        };
        for part in tile.draws {
            for caster in part.casters {
                commands.entity(caster).try_despawn();
            }
            if tile.visible {
                self.blocks[part.span.block].visibility(false, commands);
            }
            changes.storage(
                self.rows.as_ref().unwrap(),
                part.span.offset(),
                vec![0; part.span.range.len() * 32],
            );
            self.retired.push((part.span, changes.retire()));
        }
    }

    pub fn attachments(
        &self,
        tile: Option<&TileRows>,
        lost: &std::collections::BTreeSet<String>,
        old: &std::collections::BTreeSet<String>,
        changes: &Changes,
    ) {
        let Some(tile) = tile else { return };
        for id in old.symmetric_difference(lost) {
            if let Some(rows) = tile.placements.get(id) {
                for &(offset, flags) in rows {
                    changes.storage(
                        self.rows.as_ref().unwrap(),
                        offset,
                        if lost.contains(id) { 0u32 } else { flags }
                            .to_ne_bytes()
                            .to_vec(),
                    );
                }
            }
        }
    }
    pub fn visibility(
        &mut self,
        tile: Option<&mut TileRows>,
        visible: bool,
        commands: &mut Commands,
        models: &Models,
        changes: &Changes,
    ) {
        let Some(tile) = tile else {
            return;
        };
        if tile.visible == visible {
            return;
        }
        tile.visible = visible;
        for part in &tile.draws {
            self.blocks[part.span.block].visibility(visible, commands);
            for &caster in &part.casters {
                commands.entity(caster).insert(if visible {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                });
            }
            changes.storage(
                self.rows.as_ref().unwrap(),
                part.span.offset() + 24,
                (if visible { 1f32 } else { 0. }).to_ne_bytes().to_vec(),
            );
        }
        if !visible {
            if let Some(root) = tile.shown.take() {
                commands.entity(root).try_despawn();
            }
            return;
        }
        if tile.moving.is_empty() {
            return;
        }
        let parent = commands
            .spawn((
                Transform::IDENTITY,
                Visibility::Inherited,
                ChildOf(tile.root),
            ))
            .id();
        tile.shown = Some(parent);
        let mut bones = Vec::new();
        for (at, place, id, _) in &tile.moving {
            let mut root = commands.spawn((*place, Visibility::Inherited, ChildOf(parent)));
            if let Some(id) = id {
                models.play(*at, &mut root, id, 0);
            }
            let root = root.id();
            bones.push(self.shapes[at].rig.spawn(root, commands));
        }
        for part in &tile.draws {
            let Some((i, d, source)) = part.driver else {
                continue;
            };
            let block = &self.blocks[part.span.block];
            let mut entity = commands.spawn((
                Mesh3d(self.mesh.clone().unwrap()),
                MeshMaterial3d(block.material.clone()),
                part.span.tag(),
                bevy::camera::visibility::NoAutoAabb,
                part.bounds,
                ChildOf(bones[i][&d]),
            ));
            if !block.shadow {
                entity.insert(NotShadowCaster);
            } else if let Some((instance, source)) = tile.moving[i].3.clone().zip(source) {
                entity.insert(FixtureCaster(LightOwnerId(instance, source)));
            }
        }
    }

    fn allocate(
        blocks: &mut Vec<Block>,
        material: &Handle<ClusterMaterial>,
        shadow: bool,
        moving: bool,
        n: usize,
        origin: DVec3,
    ) -> Span {
        let found = blocks.iter().enumerate().find_map(|(i, b)| {
            if b.material != *material
                || b.shadow != shadow
                || b.moving != moving
                || (!moving && b.origin != origin)
            {
                return None;
            }
            let j = b.free.iter().position(|r| r.len() >= n)?;
            Some((i, j))
        });
        let (block, index) = found.unwrap_or_else(|| {
            let free = std::iter::once(0..BLOCK).collect();
            blocks.push(Block {
                material: material.clone(),
                origin,
                shadow,
                moving,
                entity: None,
                visible: 0,
                free,
                bounds: Aabb::default(),
            });
            (blocks.len() - 1, 0)
        });
        let free = &mut blocks[block].free[index];
        let range = free.start..free.start + n;
        free.start += n;
        Span { block, range }
    }

    pub fn prepare(
        &mut self,
        submission: Submission,
        commands: &mut Commands,
        origin: DVec3,
        frame: (crate::regional::GridPlacement, f64),
        assets: &mut ClusterAssets,
        trees: Option<&AshfoxLayerArrays>,
        opening: bool,
    ) -> Option<TileRows> {
        // Let Bevy specialize the first view while its other tiles load. The
        // span header keeps every vertex collapsed until publication.
        let visibility = if opening {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        // Every static row is local to a floating-origin cell, including after
        // reuse. A distant placement must not inherit an old page's precision.
        let size = assets.origin.config().cell_size_m;
        let (cell, _) = normalize_cell_local(GridCell::default(), origin, size).ok()?;
        let cell_origin = cell.0.as_dvec3() * size;
        let mut groups = Groups::default();
        let (root, mut waiting) = match submission {
            Submission::Cells(root, batches, metres, motions) => {
                for (&at, batch) in batches {
                    let shape = self.shapes.get(&at)?;
                    for &[x, y, z, bits] in batch {
                        let pos = DVec3::new(x as f64 + 0.5, y as f64 * 0.5, z as f64 + 0.5);
                        let place = Transform::from_translation((pos * metres - origin).as_vec3())
                            .with_rotation(super::spawn::quarter((4 - (bits & 3)) as u8 & 3));
                        let cell = [x, y.div_euclid(2), z];
                        let active = !motions.is_empty() && motions.contains_key(&cell);
                        for row in &shape.rows {
                            let binding = row
                                .driver
                                .filter(|_| active)
                                .map(|part| (cell, part, place));
                            let place = row.driver.map_or(place, |part| {
                                place.mul_transform(shape.poses[((bits >> 2) & 15) as usize][part])
                            });
                            groups
                                .rows
                                .entry((row.surface, row.shadow, None))
                                .or_default()
                                .push((
                                    place,
                                    row,
                                    row.source.filter(|_| bits & 128 != 0).map(|source| {
                                        LightOwnerId(LightInstance::Cell(root, cell), source)
                                    }),
                                    ((bits as u32 >> 8) << 7)
                                        | (if bits & 64 == 0 {
                                            0
                                        } else if bits & 60 == 0 {
                                            2
                                        } else {
                                            1
                                        } << 30),
                                    binding,
                                    None,
                                ));
                        }
                    }
                }
                (root, None)
            }
            Submission::Tile(tile) => {
                tile.wanted.retain_mut(|(at, place, id, fixture)| {
                    let Some(shape) = self.shapes.get(at) else {
                        return true;
                    };
                    groups.add(*at, shape, *place, id.take(), fixture.take());
                    false
                });
                tile.plants.retain(|(at, places)| {
                    let Some(shape) = self.shapes.get(at) else {
                        return true;
                    };
                    for place in places {
                        groups.add(*at, shape, *place, None, None);
                    }
                    false
                });
                (tile.root, Some(&mut tile.assets))
            }
        };
        if groups.rows.is_empty() {
            return None;
        }

        let mut draws = Vec::new();
        let mut animated = Vec::new();
        let mut placements = HashMap::<String, Vec<(u64, u32)>>::new();
        self.retired.retain(|(span, done)| {
            if !done.load(Ordering::Acquire) {
                return true;
            }
            let free = &mut self.blocks[span.block].free;
            free.push(span.range.clone());
            free.sort_unstable_by_key(|r| r.start);
            free.dedup_by(|b, a| {
                if a.end == b.start {
                    a.end = b.end;
                    true
                } else {
                    false
                }
            });
            false
        });
        let rows = storage(&mut self.rows, assets, 32 * BLOCK as u64);
        for ((surface, shadow, driver), entries) in groups.rows {
            // flora_position applies wind in world axes after the row rotation.
            let mut sway = Vec3::new(0.82 + 0.57 * 0.22, 0.12 * 0.22, 0.57 + 0.82 * 0.22)
                * (0.75 * f32::from_bits(surface.flora[0]).max(0.));
            if let Some((i, joint, _)) = driver
                && sway != Vec3::ZERO
            {
                let (at, place, ..) = &groups.moving[i];
                let scale = place.scale.abs().min_element() * self.shapes[at].rig.min_scale(joint);
                sway = Vec3::splat(sway.length() / scale);
            }
            let handle = self.materials.entry(surface).or_insert_with(|| {
                let arrays = surface.page.map(|i| &self.pages[i]).or(trees).unwrap();
                assets.materials.add(material(
                    surface,
                    arrays,
                    self.corners.clone().unwrap(),
                    rows.clone(),
                ))
            });
            if let Some(w) = waiting.as_mut() {
                w.materials.push(handle.id().untyped());
            }
            let material = handle.clone();
            // Preserve the depth-tie order of 32-row vegetation groups within a
            // surface. Read groups back to front, keeping authored rows in order.
            let mut ordered = entries.chunks(32).rev().flatten();
            for block in entries.chunks(BLOCK - 1) {
                let span = Self::allocate(
                    &mut self.blocks,
                    &material,
                    shadow,
                    driver.is_some(),
                    block.len() + 1,
                    cell_origin,
                );
                let page = &mut self.blocks[span.block];
                let delta = if driver.is_some() {
                    Vec3::ZERO
                } else {
                    (origin - page.origin).as_vec3()
                };
                // The first row of a span holds its origin and visibility. Keep the
                // original local translation to preserve the order of float additions.
                let mut slots = Vec::<Slot>::with_capacity(block.len() + 1);
                slots.push([delta.extend(0.).to_array(), [0.; 4]]);
                let mut min = Vec3::splat(f32::INFINITY);
                let mut max = Vec3::splat(f32::NEG_INFINITY);
                let mut ranges = Vec::new();
                for &(place, row, ref fixture, state, binding, ref owner) in
                    ordered.by_ref().take(block.len())
                {
                    // Stereographic projection keeps all three rotation axes in the
                    // existing row, including half turns without cancellation.
                    let q = place.rotation;
                    let turn = q.xyz() * (q.w.signum() / (1. + q.w.abs()));
                    // Each span contains at most 127 instances. Store the distance
                    // to its header so moving rows keep both light channels.
                    let flags = slots.len() as u32 | state;
                    if let Some(id) = owner {
                        placements
                            .entry(id.clone())
                            .or_default()
                            .push((span.offset() + 32 * slots.len() as u64 + 28, flags));
                    }
                    let center = place.transform_point(row.bounds.center.into()) + delta;
                    let half = Mat3::from_quat(place.rotation).abs()
                        * Vec3::from(row.bounds.half_extents)
                        + sway;
                    min = min.min(center - half);
                    max = max.max(center + half);
                    if shadow && driver.is_none() {
                        let region = ((origin + place.translation.as_dvec3()) / 64.).floor();
                        ShadowRange::append(&mut ranges, region, center, half, fixture.clone());
                    }
                    if let Some((cell, part, base)) = binding {
                        animated.push((
                            cell,
                            part,
                            base,
                            span.offset() + 32 * slots.len() as u64,
                            row.tag,
                            flags,
                        ));
                    }
                    slots.push([
                        place.translation.extend(f32::from_bits(row.tag)).to_array(),
                        turn.extend(f32::from_bits(flags)).to_array(),
                    ]);
                }
                let bounds = Aabb::from_min_max(min, max);
                let mut casters = Vec::with_capacity(ranges.len());
                if driver.is_none() {
                    page.bounds = if page.entity.is_none() {
                        bounds
                    } else {
                        Aabb::from_min_max(
                            page.bounds.min().min(min.into()).into(),
                            page.bounds.max().max(max.into()).into(),
                        )
                    };
                    let entity = page.entity.get_or_insert_with(|| {
                        let placed = place(
                            page.origin,
                            frame,
                            assets.origin.config(),
                            assets.origin.anchor_cell(),
                        )
                        .unwrap();
                        commands
                            .spawn((
                                NotShadowCaster,
                                Mesh3d(self.mesh.clone().unwrap()),
                                MeshMaterial3d(material.clone()),
                                MeshTag::new(
                                    ((span.block * BLOCK) as u32) << 7 | (BLOCK as u32 - 1),
                                ),
                                bevy::camera::visibility::NoAutoAabb,
                                placed,
                                visibility,
                                FloatingOriginRoot,
                            ))
                            .id()
                    });
                    commands.entity(*entity).insert(page.bounds);
                    let mut first = span.offset() / 32 + 1;
                    for range in ranges {
                        let mut caster = commands.spawn((
                            Mesh3d(self.shadow_mesh.clone().unwrap()),
                            MeshMaterial3d(material.clone()),
                            MeshTag::new((first as u32) << 7 | (range.len - 1)),
                            bevy::camera::visibility::NoAutoAabb,
                            Aabb::from_min_max(range.min, range.max),
                            visibility,
                            ChildOf(*entity),
                        ));
                        if let Some(owner) = range.fixture.clone() {
                            caster.insert(FixtureCaster(owner));
                        }
                        // Cameras queue meshes through VisibilityClass. Bevy's
                        // light visibility systems query Mesh3d directly.
                        caster.queue(|mut e: EntityWorldMut| {
                            e.get_mut::<bevy::camera::visibility::VisibilityClass>()
                                .unwrap()
                                .clear();
                        });
                        casters.push(caster.id());
                        first += u64::from(range.len);
                    }
                }
                let bytes = slots
                    .into_iter()
                    .flatten()
                    .flatten()
                    .flat_map(f32::to_ne_bytes)
                    .collect();
                assets.changes.storage(&rows, span.offset(), bytes);
                draws.push(Draw {
                    casters,
                    driver,
                    span,
                    bounds,
                });
            }
        }
        storage(
            &mut self.rows,
            assets,
            (self.blocks.len() * BLOCK * 32) as u64,
        );
        if let Some(w) = waiting {
            w.meshes.push(self.mesh.as_ref().unwrap().id());
            w.meshes.push(self.shadow_mesh.as_ref().unwrap().id());
        }
        Some(TileRows {
            root,
            shown: None,
            visible: false,
            draws,
            moving: groups.moving,
            animated,
            placements,
        })
    }
}

const BLOCK: usize = 128;
type Slot = [[f32; 4]; 2];
type Driver = Option<(usize, usize, Option<usize>)>;
fn storage(
    handle: &mut Option<Handle<ShaderBuffer>>,
    assets: &mut ClusterAssets,
    size: u64,
) -> Handle<ShaderBuffer> {
    let h = handle.get_or_insert_with(|| {
        let mut buffer =
            ShaderBuffer::with_size(size.next_power_of_two(), RenderAssetUsages::default());
        buffer.copy_on_resize = true;
        assets.buffers.add(buffer)
    });
    if assets.buffers.get(&*h).unwrap().buffer_size() < size {
        assets
            .buffers
            .get_mut(&*h)
            .unwrap()
            .resize_buffer(size.next_power_of_two());
    }
    h.clone()
}
struct Block {
    origin: DVec3,
    material: Handle<ClusterMaterial>,
    shadow: bool,
    moving: bool,
    entity: Option<Entity>,
    bounds: Aabb,
    free: Vec<Range<usize>>,
    visible: usize,
}
impl Block {
    fn visibility(&mut self, show: bool, commands: &mut Commands) {
        if let Some(entity) = self.entity {
            let before = self.visible;
            if show {
                self.visible += 1;
            } else {
                self.visible -= 1;
            }
            if (before == 0) != (self.visible == 0) {
                commands.entity(entity).insert(if show {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                });
            }
        }
    }
}
struct Span {
    block: usize,
    range: Range<usize>,
}
impl Span {
    fn offset(&self) -> u64 {
        ((self.block * BLOCK + self.range.start) * 32) as u64
    }
    fn tag(&self) -> MeshTag {
        MeshTag::new(((self.offset() / 32 + 1) as u32) << 7 | (self.range.len() as u32 - 2))
    }
}
const SHADOW_ROWS: usize = 32;
struct ShadowRange {
    fixture: Option<LightOwnerId>,
    region: DVec3,
    min: Vec3,
    max: Vec3,
    len: u32,
}
impl ShadowRange {
    fn append(
        ranges: &mut Vec<Self>,
        region: DVec3,
        center: Vec3,
        half: Vec3,
        fixture: Option<LightOwnerId>,
    ) {
        if let Some(last) = ranges.last_mut()
            && last.region == region
            && last.fixture == fixture
            && last.len < SHADOW_ROWS as u32
        {
            last.min = last.min.min(center - half);
            last.max = last.max.max(center + half);
            last.len += 1;
        } else {
            ranges.push(Self {
                fixture,
                region,
                min: center - half,
                max: center + half,
                len: 1,
            });
        }
    }
}
struct Draw {
    casters: Vec<Entity>,
    driver: Driver,
    span: Span,
    bounds: Aabb,
}
pub(super) struct TileRows {
    placements: HashMap<String, Vec<(u64, u32)>>,
    pub(super) animated: Vec<([i32; 3], usize, Transform, u64, u32, u32)>,
    root: Entity,
    shown: Option<Entity>,
    visible: bool,
    draws: Vec<Draw>,
    moving: Vec<Placement>,
}
type Entries<'a> = Vec<(
    Transform,
    &'a super::cluster_shape::Row,
    Option<LightOwnerId>,
    u32,
    Option<([i32; 3], usize, Transform)>,
    Option<String>,
)>;
#[derive(Default)]
struct Groups<'a> {
    moving: Vec<Placement>,
    rows: HashMap<(Surface, bool, Driver), Entries<'a>>,
}
impl<'a> Groups<'a> {
    fn add(
        &mut self,
        at: usize,
        shape: &'a Shape,
        place: Transform,
        id: Option<String>,
        fixture: Option<LightInstance>,
    ) {
        let index = self.moving.len();
        if shape.rows.iter().any(|r| r.driver.is_some()) {
            self.moving.push((at, place, id.clone(), fixture.clone()));
        }
        for row in &shape.rows {
            let driver = row.driver.map(|d| (index, d, row.source));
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
                    fixture
                        .clone()
                        .zip(row.source)
                        .map(|(instance, source)| LightOwnerId(instance, source)),
                    255 << 7,
                    None,
                    id.clone(),
                ));
        }
    }
}
