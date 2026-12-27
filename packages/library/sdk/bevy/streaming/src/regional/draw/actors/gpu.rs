//! Native mesh instances share a rigid mesh and BAT. The tag indexes just
//! two frame addresses and the STEP selection, so Bevy can reorder instances independently per view.
use super::bat::{Bat, Meta};
use ashfox_bevy_animation::gltf::CrowdRig;
use ashfox_bevy_look::{ASHFOX_SHELTER_TAG, AshfoxWetMaterial, AshfoxWetnessState};
use bevy::{
    asset::{RenderAssetUsages, uuid_handle},
    camera::primitives::Aabb,
    ecs::system::SystemParam,
    gltf::GltfMaterialExtras,
    light::NotShadowCaster,
    mesh::{
        MeshTag, MeshVertexBufferLayoutRef, VertexAttributeValues,
        skinning::{SkinnedMesh, SkinnedMeshInverseBindposes},
    },
    pbr::{ExtendedMaterial, MaterialExtension, MaterialExtensionKey, MaterialExtensionPipeline},
    prelude::*,
    render::{
        erased_render_asset::ErasedRenderAssetPlugin,
        render_resource::{AsBindGroup, RenderPipelineDescriptor, SpecializedMeshPipelineError},
        renderer::RenderDevice,
        storage::ShaderBuffer,
    },
    shader::ShaderRef,
    world_serialization::WorldAsset,
};
use std::collections::HashMap;

const PAINT: Handle<Shader> = uuid_handle!("3c49687a-c240-4012-b66b-adc7fd62a928");
const SHADER: Handle<Shader> = uuid_handle!("bcaf4134-3aa4-4e40-913d-21e2907f90e6");

pub(in crate::regional::draw) fn install(app: &mut App) {
    let shader = Shader::from_wesl(include_str!("vertex.wgsl"), "ashfox_crowd.wesl");
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(SHADER.id(), shader)
        .unwrap();
    let wet = ashfox_bevy_look::wet_material::build_wet_extension_shader();
    let fragment=wet.source.as_str().replace("let room = room_at",r#"
        @if(VERTEX_UVS_A) {
            let index=(get_tag(in.instance_index)&0x7fffffffu)>>8u;
            @if(ASHFOX_CROWD)
            let word=actor_frames[3u*index+2u];
            @else
            let word=actor_frames[index];
            let dx=dpdx(in.uv);
            let dy=dpdy(in.uv);
            if word!=0u {
                for(var i=0u;i<arrayLength(&tiles);i++){
                    let tile=tiles[i];
                    if ((word & tile.mask)==tile.value && all(in.uv>=tile.rect.xy) && all(in.uv<tile.rect.zw)){
                        pbr_input.material.base_color=pbr_bindings::material.base_color*textureSampleGrad(pbr_bindings::base_color_texture,pbr_bindings::base_color_sampler,in.uv+tile.offset,dx,dy);
                        @if(VERTEX_COLORS){pbr_input.material.base_color*=in.color;}
                        break;
                    }
                }
            }
        }
        let room = room_at"#);
    let source = format!(
        r#"import bevy_pbr::render::pbr_bindings;
{fragment}
struct Tile {{rect:vec4<f32>,offset:vec2<f32>,mask:u32,value:u32}}
@group(3) @binding(109) var<storage,read> actor_frames:array<u32>;
@group(3) @binding(111) var<storage,read> tiles:array<Tile>;"#
    );
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(PAINT.id(), Shader::from_wesl(source, "ashfox_actor.wesl"))
        .unwrap();
    Plugin::build(&MaterialPlugin::<Painted>::default(), app);
    Plugin::finish(
        &ErasedRenderAssetPlugin::<MeshMaterial3d<Painted>>::default(),
        app,
    );
    app.add_systems(
        PostUpdate,
        paint_actors
            .after(bevy::transform::TransformSystems::Propagate)
            .before(bevy::asset::AssetEventSystems),
    );
    Plugin::build(&MaterialPlugin::<Surface>::default(), app);
    Plugin::finish(
        &ErasedRenderAssetPlugin::<MeshMaterial3d<Surface>>::default(),
        app,
    );
}

#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
struct Skin {
    #[texture(107, filterable = false, visibility(vertex))]
    poses: Handle<Image>,
    #[uniform(108)]
    scale: Vec4,
}
#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
struct Paint {
    #[storage(109, read_only, visibility(vertex, fragment))]
    frames: Handle<ShaderBuffer>,
    #[storage(111, read_only, visibility(fragment))]
    tiles: Handle<ShaderBuffer>,
}
type Painted = ExtendedMaterial<AshfoxWetMaterial, Paint>;
impl MaterialExtension for Paint {
    fn fragment_shader() -> ShaderRef {
        PAINT.clone().into()
    }
}
type Surface = ExtendedMaterial<Painted, Skin>;
impl MaterialExtension for Skin {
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
        if let Some(fragment) = &mut desc.fragment {
            fragment.shader_defs.push("ASHFOX_CROWD".into());
        }
        let mut attrs = vec![
            Mesh::ATTRIBUTE_POSITION.at_shader_location(0),
            Mesh::ATTRIBUTE_NORMAL.at_shader_location(1),
            Mesh::ATTRIBUTE_UV_0.at_shader_location(2),
            Mesh::ATTRIBUTE_JOINT_INDEX.at_shader_location(6),
        ];
        for (attr, location, flag) in [
            (Mesh::ATTRIBUTE_TANGENT, 4, "VERTEX_TANGENTS"),
            (Mesh::ATTRIBUTE_COLOR, 5, "VERTEX_COLORS"),
        ] {
            if layout.0.contains(attr) {
                attrs.push(attr.at_shader_location(location));
                if !desc.vertex.shader_defs.contains(&flag.into()) {
                    desc.vertex.shader_defs.push(flag.into());
                }
            }
        }
        desc.vertex.buffers = vec![layout.0.get_layout(&attrs)?];
        Ok(())
    }
}

#[derive(SystemParam)]
pub(super) struct Upload<'w> {
    device: Res<'w, RenderDevice>,
    worlds: Res<'w, Assets<WorldAsset>>,
    meshes: ResMut<'w, Assets<Mesh>>,
    standard: Res<'w, Assets<StandardMaterial>>,
    images: ResMut<'w, Assets<Image>>,
    binds: Res<'w, Assets<SkinnedMeshInverseBindposes>>,
    materials: ResMut<'w, Assets<Surface>>,
    frames: ResMut<'w, Assets<ShaderBuffer>>,
}

struct Part {
    mesh: Handle<Mesh>,
    material: Handle<Surface>,
    shadow: bool,
}
pub(super) struct Batch {
    pub rig: CrowdRig,
    pub meta: Meta,
    parts: Vec<Part>,
    bounds: Aabb,
    frames: Handle<ShaderBuffer>,
    states: Vec<[u32; 3]>,
    anchors: HashMap<String, (u32, Vec4)>,
    poses: Handle<Image>,
    capacity: usize,
}

impl Upload<'_> {
    pub fn build(&mut self, scene: &Handle<WorldAsset>, bat: Bat) -> Result<Batch, String> {
        let limits = self.device.limits();
        if bat.meta.width.max(bat.meta.height) > limits.max_texture_dimension_2d
            || limits.max_storage_buffers_per_shader_stage == 0
        {
            return Err("crowd exceeds device texture or storage limits".into());
        }
        let world = &self.worlds.get(scene).ok_or("missing actor scene")?.world;
        let rig = CrowdRig::from_world(world).ok_or("missing actor binding")?;
        let mut parts = Vec::new();
        let mut anchors = HashMap::new();
        for node in world.iter_entities() {
            let Some(handle) = node.get::<Mesh3d>() else {
                continue;
            };
            let material = node
                .get::<MeshMaterial3d<StandardMaterial>>()
                .and_then(|h| self.standard.get(&h.0))
                .ok_or("missing actor material")?;
            let mesh = self.meshes.get(&handle.0).ok_or("missing actor mesh")?;
            let skin = node
                .get::<SkinnedMesh>()
                .ok_or("actor primitive has no skin")?;
            let binds = self
                .binds
                .get(&skin.inverse_bindposes)
                .ok_or("missing actor binds")?;
            if binds.len() != bat.meta.bone_count as usize || binds.len() != skin.joints.len() {
                return Err("BAT bind count".into());
            }
            for (i, &e) in skin.joints.iter().enumerate() {
                let raw = world
                    .get::<bevy::gltf::GltfExtras>(e)
                    .ok_or("missing skin joint")?;
                let extra: serde_json::Value =
                    serde_json::from_str(&raw.value).map_err(|e| e.to_string())?;
                let id = extra["ashfoxId"].as_str().ok_or("missing skin id")?;
                let bind = binds[i].inverse();
                anchors.insert(id.to_owned(), (i as u32, bind.w_axis));
                // A rigid socket is an offset in its joint frame. Resolve it
                // once, then sample that one BAT row only on a crossing.
                for child in world.get::<Children>(e).into_iter().flatten() {
                    let Some(raw) = world.get::<bevy::gltf::GltfExtras>(*child) else {
                        continue;
                    };
                    let data: serde_json::Value =
                        serde_json::from_str(&raw.value).map_err(|e| e.to_string())?;
                    let hook = &data["ashfox"]["hook"];
                    if hook["kind"] == "anchor"
                        && let Some(name) = hook["id"].as_str()
                        && let Some(local) = world.get::<Transform>(*child)
                    {
                        anchors.insert(
                            name.to_owned(),
                            (i as u32, bind * local.translation.extend(1.)),
                        );
                    }
                }
            }
            let (
                Some(VertexAttributeValues::Uint16x4(indices)),
                Some(VertexAttributeValues::Float32x4(weights)),
            ) = (
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_INDEX),
                mesh.attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT),
            )
            else {
                return Err("invalid BAT joint attributes".into());
            };
            if indices.len() != mesh.count_vertices()
                || weights.len() != indices.len()
                || indices
                    .iter()
                    .zip(weights)
                    .any(|(j, w)| u32::from(j[0]) >= bat.meta.bone_count || *w != [1., 0., 0., 0.])
            {
                return Err("expected rigid BAT joints".into());
            }
            let mut rigid = mesh.clone();
            rigid.remove_attribute(Mesh::ATTRIBUTE_JOINT_WEIGHT);
            rigid.asset_usage = RenderAssetUsages::RENDER_WORLD;
            let tiles = paint_tiles(node.get::<GltfMaterialExtras>())?;
            parts.push((
                rigid,
                material.clone(),
                !node.contains::<NotShadowCaster>(),
                tiles,
            ));
        }
        if parts.is_empty() {
            return Err("empty BAT skin".into());
        }
        let bounds = bat.bounds;
        let scale = Vec3::from_array(bat.meta.normal_scale.unwrap_or([1.; 3])).extend(0.);
        let poses = self.images.add(bat.image);
        let frames = self.frames.add(ShaderBuffer::from(vec![[0_u32; 3]]));
        let extension = Skin {
            poses: poses.clone(),
            scale,
        };
        let parts = parts
            .into_iter()
            .map(|(mesh, base, shadow, tiles)| Part {
                mesh: self.meshes.add(mesh),
                material: self.materials.add(ExtendedMaterial {
                    base: ExtendedMaterial {
                        base: ExtendedMaterial {
                            base,
                            extension: default(),
                        },
                        extension: Paint {
                            frames: frames.clone(),
                            tiles: self.frames.add(ShaderBuffer::from(tiles)),
                        },
                    },
                    extension: extension.clone(),
                }),
                shadow,
            })
            .collect();
        let capacity = (limits.max_storage_buffer_binding_size as usize / 12).min(1 << 23);
        Ok(Batch {
            parts,
            rig,
            meta: bat.meta,
            bounds,
            frames,
            states: Vec::new(),
            anchors,
            poses,
            capacity,
        })
    }
}

impl Batch {
    pub fn begin(&mut self) {
        self.states.clear()
    }
    pub fn can_draw(&self, action: &str) -> bool {
        self.rig.clip(action).is_some_and(|(c, _)| {
            c.cues.iter().all(|cue| {
                cue.anchor
                    .as_ref()
                    .is_none_or(|a| self.anchors.contains_key(a))
            })
        })
    }
    pub fn anchor(&self, assets: &Upload, name: &str, frame: f32) -> Vec3 {
        let (joint, point) = self.anchors[name];
        let image = assets.images.get(&self.poses).unwrap();
        let sample = |row| {
            Vec3::from_array(std::array::from_fn(|i| {
                super::bat::texel(image, row * self.meta.width + joint * 3 + i as u32).dot(point)
            }))
        };
        sample(frame.floor() as u32).lerp(sample(frame.ceil() as u32), frame.fract())
    }
    pub fn draw(
        &mut self,
        commands: &mut Commands,
        root: Entity,
        meshes: &mut Vec<Entity>,
        frames: [u32; 3],
        shelter: u8,
    ) {
        if self.states.len() >= self.capacity {
            error!("crowd exceeds device storage capacity for {root}");
            for mesh in meshes.drain(..) {
                commands.entity(mesh).try_despawn();
            }
            return;
        }
        let tag = MeshTag::new(
            ASHFOX_SHELTER_TAG | ((self.states.len() as u32) << 8) | u32::from(shelter),
        );
        self.states.push(frames);
        if meshes.is_empty() {
            for part in &self.parts {
                let mut mesh = commands.spawn((
                    Visibility::Visible,
                    ChildOf(root),
                    Mesh3d(part.mesh.clone()),
                    MeshMaterial3d(part.material.clone()),
                    self.bounds,
                    tag.clone(),
                ));
                if !part.shadow {
                    mesh.insert(NotShadowCaster);
                }
                meshes.push(mesh.id());
            }
        } else {
            for &e in meshes.iter() {
                commands.entity(e).insert(tag.clone());
            }
        }
    }
    pub fn commit(
        &self,
        assets: &mut Upload,
        plan: Option<&ashfox_bevy_look::AshfoxLookPlan>,
        time: f32,
    ) {
        if self.states.is_empty() {
            return;
        }
        if let Some(mut buffer) = assets.frames.get_mut(&self.frames) {
            buffer.clear();
            buffer.extend_from_slice(&self.states);
        }
        if let Some(plan) = plan {
            for part in &self.parts {
                if let Some(mut mat) = assets.materials.get_mut(&part.material) {
                    mat.base.base.extension.params.apply_state(
                        plan,
                        AshfoxWetnessState::from_plan(plan),
                        time,
                    );
                }
            }
        }
    }
}

#[derive(serde::Deserialize)]
struct Tile {
    rect: [f32; 4],
    offset: [f32; 2],
    mask: u32,
    value: u32,
}
fn paint_tiles(raw: Option<&GltfMaterialExtras>) -> Result<Vec<[u32; 8]>, String> {
    #[derive(serde::Deserialize, Default)]
    struct Table {
        #[serde(default, rename = "ashfoxPatches")]
        tiles: Vec<Tile>,
    }
    let table: Table = raw
        .map(|data| serde_json::from_str(&data.value))
        .transpose()
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let mut rows = Vec::new();
    for t in table.tiles {
        let [x, y, r, b] = t.rect.map(f32::to_bits);
        let [u, v] = t.offset.map(f32::to_bits);
        rows.push([x, y, r, b, u, v, t.mask, t.value]);
    }
    if rows.is_empty() {
        rows.push([0; 8]);
    }
    Ok(rows)
}

#[derive(Component)]
struct PaintedBy(Entity, bevy::asset::UntypedAssetId);

type PaintMesh = (
    Entity,
    &'static GltfMaterialExtras,
    Option<&'static MeshMaterial3d<AshfoxWetMaterial>>,
    Option<&'static MeshMaterial3d<StandardMaterial>>,
    Option<&'static PaintedBy>,
    Option<&'static MeshTag>,
);
type SharedPaint = (Handle<Painted>, Option<Handle<AshfoxWetMaterial>>, bool);

#[derive(Default)]
struct PaintBatch {
    frames: Option<Handle<ShaderBuffer>>,
    materials: HashMap<bevy::asset::UntypedAssetId, SharedPaint>,
    states: Vec<u32>,
}
#[derive(SystemParam)]
struct PaintSources<'w, 's> {
    actors: Query<'w, 's, (Entity, &'static ashfox_bevy_animation::AshfoxAnimationActor)>,
    children: Query<'w, 's, &'static Children>,
    meshes: Query<'w, 's, PaintMesh>,
    standard: Res<'w, Assets<StandardMaterial>>,
    wet: Res<'w, Assets<AshfoxWetMaterial>>,
    materials: ResMut<'w, Assets<Painted>>,
    buffers: ResMut<'w, Assets<ShaderBuffer>>,
}
fn paint_actors(mut commands: Commands, mut sources: PaintSources, mut batch: Local<PaintBatch>) {
    batch.states.clear();
    for (_, _, live) in batch.materials.values_mut() {
        *live = false;
    }
    for (root, actor) in &sources.actors {
        let Some(word) = actor.paint_word() else {
            continue;
        };
        let index = batch.states.len() as u32;
        batch.states.push(word);
        let frames = batch
            .frames
            .get_or_insert_with(|| sources.buffers.add(ShaderBuffer::from(vec![0u32])))
            .clone();
        for child in sources.children.iter_descendants(root) {
            let Ok((entity, raw, wet, standard, bound, tag)) = sources.meshes.get(child) else {
                continue;
            };
            if let Some(bound) = bound {
                if bound.0 != root {
                    continue;
                }
                if let Some((_, _, live)) = batch.materials.get_mut(&bound.1) {
                    *live = true;
                }
            } else {
                if !raw.value.contains("ashfoxPatches") {
                    continue;
                }
                let Some(key) = wet
                    .map(|h| h.id().untyped())
                    .or_else(|| standard.map(|h| h.id().untyped()))
                else {
                    continue;
                };
                let (h, _, live) = match batch.materials.entry(key) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        let Ok(tiles) = paint_tiles(Some(raw)) else {
                            continue;
                        };
                        let base = if let Some(material) = wet.and_then(|h| sources.wet.get(&h.0)) {
                            material.clone()
                        } else if let Some(material) =
                            standard.and_then(|h| sources.standard.get(&h.0))
                        {
                            ExtendedMaterial {
                                base: material.clone(),
                                extension: default(),
                            }
                        } else {
                            continue;
                        };
                        let tiles = sources.buffers.add(ShaderBuffer::from(tiles));
                        let handle = sources.materials.add(ExtendedMaterial {
                            base,
                            extension: Paint {
                                frames: frames.clone(),
                                tiles,
                            },
                        });
                        entry.insert((handle, wet.map(|h| h.0.clone()), true))
                    }
                };
                *live = true;
                commands
                    .entity(entity)
                    .remove::<(
                        MeshMaterial3d<AshfoxWetMaterial>,
                        MeshMaterial3d<StandardMaterial>,
                    )>()
                    .insert((PaintedBy(root, key), MeshMaterial3d(h.clone())));
            }
            let value = (tag.map_or(0, |t| t.value) & 0x800000ff) | (index << 8);
            if tag.is_none_or(|t| t.value != value) {
                commands.entity(entity).insert(MeshTag::new(value));
            }
        }
    }
    batch.materials.retain(|_, (handle, source, live)| {
        if *live
            && let Some(base) = source.as_ref().and_then(|h| sources.wet.get(h))
            && let Some(mut mat) = sources.materials.get_mut(handle.id())
        {
            mat.base.extension = base.extension.clone();
        }
        *live
    });
    if batch.states.is_empty() {
        *batch = default();
        return;
    }
    if let Some(mut buffer) = batch
        .frames
        .as_ref()
        .and_then(|h| sources.buffers.get_mut(h))
    {
        buffer.clear();
        buffer.extend_from_slice(&batch.states);
    }
}
