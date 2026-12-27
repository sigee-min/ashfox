use bevy::{
    animation::{AnimatedBy, AnimationTargetId},
    asset::uuid_handle,
    camera::primitives::Aabb,
    ecs::system::SystemParam,
    gltf::{
        GltfMaterial, GltfMesh, GltfNode, GltfPrimitive,
        gltf::json::{Value, deserialize},
    },
    mesh::{MeshTag, MeshVertexBufferLayoutRef},
    pbr::{MaterialPipeline, MaterialPipelineKey},
    prelude::*,
    render::{
        erased_render_asset::ErasedRenderAssetPlugin,
        render_resource::{AsBindGroup, RenderPipelineDescriptor, SpecializedMeshPipelineError},
        renderer::RenderDevice,
        storage::ShaderBuffer,
    },
    shader::ShaderRef,
};

const SHADER: Handle<Shader> = uuid_handle!("1262722a-d24a-4324-a063-a34bb6655681");

pub(super) fn install(app: &mut App) {
    app.world_mut()
        .resource_mut::<Assets<Shader>>()
        .insert(
            SHADER.id(),
            Shader::from_wesl(include_str!("effect.wgsl"), "ashfox_effect.wesl"),
        )
        .unwrap();
    Plugin::build(&MaterialPlugin::<EffectMaterial>::default(), app);
    Plugin::finish(
        &ErasedRenderAssetPlugin::<MeshMaterial3d<EffectMaterial>>::default(),
        app,
    );
}

#[derive(Asset, TypePath, AsBindGroup, Clone, Debug)]
#[bind_group_data(EffectPipeline)]
struct EffectMaterial {
    pipeline: EffectPipeline,
    #[texture(0)]
    #[sampler(1)]
    image: Handle<Image>,
    #[storage(2, read_only)]
    keys: Handle<ShaderBuffer>,
    #[storage(3, read_only)]
    clocks: Handle<ShaderBuffer>,
    #[uniform(4)]
    tint: Vec4,
    blend: AlphaMode,
    order: usize,
}

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
struct EffectPipeline {
    soft: bool,
    flipbook: bool,
    erosion: bool,
    solid: bool,
}

impl From<&EffectMaterial> for EffectPipeline {
    fn from(material: &EffectMaterial) -> Self {
        material.pipeline
    }
}

impl Material for EffectMaterial {
    fn vertex_shader() -> ShaderRef {
        SHADER.clone().into()
    }
    fn fragment_shader() -> ShaderRef {
        Self::vertex_shader()
    }
    fn alpha_mode(&self) -> AlphaMode {
        self.blend
    }
    fn depth_bias(&self) -> f32 {
        // Equal-depth layers interleave after parallel extraction. Break ties in
        // layer order so Bevy can instance adjacent meshes without moving vertices.
        self.order as f32 * (16. * f32::EPSILON)
    }
    fn enable_shadows() -> bool {
        false
    }
    fn enable_prepass() -> bool {
        false
    }
    fn specialize(
        _: &MaterialPipeline,
        descriptor: &mut RenderPipelineDescriptor,
        _: &MeshVertexBufferLayoutRef,
        key: MaterialPipelineKey<Self>,
    ) -> Result<(), SpecializedMeshPipelineError> {
        let fragment = descriptor.fragment.as_mut().unwrap();
        if key.bind_group_data.flipbook {
            descriptor.vertex.shader_defs.push("FLIPBOOK".into());
            fragment.shader_defs.push("FLIPBOOK".into());
        }
        if key.bind_group_data.erosion {
            fragment.shader_defs.push("EROSION".into());
        }
        if key.bind_group_data.soft {
            if key
                .mesh_key
                .contains(bevy::pbr::MeshPipelineKey::DEPTH_PREPASS)
            {
                fragment.shader_defs.push("FLASH_DEPTH".into());
            } else {
                bevy::log::warn_once!(
                    "Effect rendered without soft intersections because this view has no DepthPrepass"
                );
            }
        }
        if !key.bind_group_data.solid {
            descriptor.primitive.cull_mode = None;
        }
        Ok(())
    }
}

struct Layer<M = Handle<EffectMaterial>> {
    mesh: Handle<Mesh>,
    material: M,
    count: u32,
    bounds: Option<Aabb>,
    transform: Transform,
    root: Transform,
    target: AnimationTargetId,
}

// Mobile effect ceiling, eight RGBA32F texels per slot.
const MAX_INSTANCES: usize = 4096;
const MAX_KEY_BYTES: usize = MAX_INSTANCES * 8 * size_of::<Vec4>();

pub(super) struct Product {
    pub(super) instances: usize,
    pub(super) key_bytes: usize,
    layers: Vec<Layer>,
    pub(super) graph: Option<(Handle<AnimationGraph>, AnimationNodeIndex)>,
}

impl Product {
    pub(super) fn check_capacity(&self, live: usize) -> Result<(), String> {
        if live + self.instances > MAX_INSTANCES {
            return Err("Effect instance capacity exceeded".into());
        }
        Ok(())
    }
    pub(super) fn spawn(&self, commands: &mut Commands, entity: Entity, slot: usize) {
        let mut player = AnimationPlayer::default();
        if let Some((graph, node)) = &self.graph {
            player.play(*node).pause();
            commands
                .entity(entity)
                .insert(AnimationGraphHandle(graph.clone()));
        }
        commands.entity(entity).insert(player);
        for layer in &self.layers {
            let root = commands
                .spawn((
                    ChildOf(entity),
                    layer.root,
                    Visibility::Inherited,
                    layer.target,
                    AnimatedBy(entity),
                ))
                .id();
            for i in 0..layer.count {
                let mut draw = commands.spawn((
                    ChildOf(root),
                    layer.transform,
                    Mesh3d(layer.mesh.clone()),
                    MeshMaterial3d(layer.material.clone()),
                    MeshTag::new(slot as u32 * layer.count + i),
                ));
                if let Some(bounds) = layer.bounds {
                    draw.insert(bounds);
                }
            }
        }
    }
}

#[derive(SystemParam)]
pub(super) struct Products<'w> {
    gltfs: Res<'w, Assets<Gltf>>,
    nodes: Res<'w, Assets<GltfNode>>,
    meshes: Res<'w, Assets<GltfMesh>>,
    materials: Res<'w, Assets<GltfMaterial>>,
    graphs: ResMut<'w, Assets<AnimationGraph>>,
    effects: ResMut<'w, Assets<EffectMaterial>>,
    pub(super) buffers: ResMut<'w, Assets<ShaderBuffer>>,
    device: Res<'w, RenderDevice>,
}

impl Products<'_> {
    pub(super) fn prepare(
        &mut self,
        model: &Handle<Gltf>,
        playback: &mut super::Playback,
        extra: usize,
    ) -> Result<Product, String> {
        let gltf = self.gltfs.get(model).ok_or("Effect glTF unloaded")?;
        let mut staged = Vec::new();
        let mut instances = 0;
        let mut key_bytes = 0;
        // Exported elements have a transform channel above the normalized mesh.
        // A burst is itself a root, with all seeded motion in the material.
        for handle in &gltf.nodes {
            let node = self.nodes.get(handle).ok_or("Missing effect node")?;
            let Some(mesh) = &node.mesh else { continue };
            let parent = gltf
                .nodes
                .iter()
                .filter_map(|n| self.nodes.get(n))
                .find(|n| n.children.contains(handle));
            let root = parent.unwrap_or(node);
            for primitive in &self
                .meshes
                .get(mesh)
                .ok_or("Missing effect mesh")?
                .primitives
            {
                let source = primitive
                    .material
                    .as_ref()
                    .and_then(|h| self.materials.get(h))
                    .ok_or("Missing effect material")?;
                let (keys, count, bounds, blend) = packet(primitive)?;
                if keys.len() * size_of::<f32>()
                    > self.device.limits().max_storage_buffer_binding_size as usize
                {
                    return Err("Effect keys exceed device storage binding limit".into());
                }
                instances += count as usize;
                key_bytes += keys.len() * size_of::<f32>();
                if instances + playback.instances + extra > MAX_INSTANCES
                    || key_bytes + playback.key_bytes > MAX_KEY_BYTES
                {
                    return Err("Effect capacity exceeded".into());
                }
                let image = source
                    .base_color_texture
                    .clone()
                    .ok_or("Missing effect texture")?;
                let color = source.base_color.to_linear();
                staged.push(Layer {
                    mesh: primitive.mesh.clone(),
                    material: (image, color, keys, blend),
                    count,
                    bounds,
                    transform: parent.map_or(Transform::IDENTITY, |_| node.transform),
                    root: root.transform,
                    target: AnimationTargetId::from_name(&Name::new(root.name.clone())),
                });
            }
        }
        if staged.is_empty() {
            return Err("No effect layers in glTF".into());
        }
        let clocks = playback
            .buffer
            .get_or_insert_with(|| self.buffers.add(ShaderBuffer::from(vec![Vec4::ZERO])));
        let mut layers = Vec::with_capacity(staged.len());
        for layer in staged {
            let (image, color, keys, blend) = layer.material;
            let order = playback.next_order;
            playback.next_order = (order + 1) % MAX_INSTANCES;
            let material = self.effects.add(EffectMaterial {
                order,
                pipeline: EffectPipeline {
                    soft: keys[5] == 1.,
                    flipbook: keys[3] > 0. && keys[5] == 1.,
                    erosion: keys[4] > 0.,
                    solid: keys[6] < 0.,
                },
                image,
                keys: self.buffers.add(ShaderBuffer::from(keys)),
                clocks: clocks.clone(),
                // The glTF alpha factor is the first curve value, not another opacity.
                tint: Vec4::new(color.red, color.green, color.blue, layer.count as f32),
                blend,
            });
            layers.push(Layer {
                material,
                mesh: layer.mesh,
                count: layer.count,
                bounds: layer.bounds,
                transform: layer.transform,
                root: layer.root,
                target: layer.target,
            });
        }
        let graph = gltf.animations.first().map(|clip| {
            let (graph, node) = AnimationGraph::from_clip(clip.clone());
            (self.graphs.add(graph), node)
        });
        Ok(Product {
            layers,
            graph,
            instances,
            key_bytes,
        })
    }
}

fn packet(primitive: &GltfPrimitive) -> Result<(Vec<f32>, u32, Option<Aabb>, AlphaMode), String> {
    let extras = primitive
        .material_extras
        .as_ref()
        .ok_or("Missing effect extras")?;
    let mut json: Value = deserialize::from_str(&extras.value).map_err(|e| e.to_string())?;
    let blend = match json["ashfoxBlendMode"].as_str() {
        Some("additive") => AlphaMode::Add,
        Some("blend") => AlphaMode::Blend,
        _ => return Err("Invalid effect blend mode".into()),
    };
    let effect = json
        .get_mut("ashfoxEffect")
        .filter(|v| v.is_object())
        .ok_or("Missing ashfoxEffect")?;
    let count: u32 = deserialize::from_value(effect["count"].take()).map_err(|e| e.to_string())?;
    let keys: Vec<f32> =
        deserialize::from_value(effect["pixels"].take()).map_err(|e| e.to_string())?;
    let rows = keys.len() / 4;
    if rows < 2
        || !keys.len().is_multiple_of(4)
        || keys.iter().any(|v| !v.is_finite())
        || !(0.0..=rows as f32).contains(&keys[2])
        || keys[2].fract() != 0.0
        || !(0.0..=4.0).contains(&keys[4])
        || keys[4].fract() != 0.
        || !matches!(keys[5], 0.0 | 1.0)
        || (count > 0 && (keys[4] != 0. || !(keys[6] == 0. || (keys[6] == -1. && keys[5] == 0.))))
        || (keys[4] != 0. && !(0.02..=0.4).contains(&keys[6]))
    {
        return Err("Invalid effect header".into());
    }
    if count == 0 && (keys[0] < 0. || keys[0] >= keys[1]) {
        return Err("Invalid effect lifetime".into());
    }
    let gains = 2 + keys[2] as usize;
    if keys[7] < 1. || keys[7] > rows as f32 || keys[7].fract() != 0. {
        return Err("Invalid effect gain count".into());
    }
    let first = gains + keys[7] as usize;
    let end = first + 2 * count as usize;
    if end + if keys[4] != 0. { 2 } else { 0 } > rows || (count == 0) != (keys[3] == 0.0) {
        return Err("Invalid effect capacity".into());
    }
    let mut last = -1.;
    for stop in keys[gains * 4..first * 4].as_chunks::<4>().0 {
        if !(0.0..=1.0).contains(&stop[0]) || stop[0] <= last || stop[1] < 0. {
            return Err("Invalid effect emission".into());
        }
        last = stop[0];
    }
    let bounds = if count > 0 {
        if keys[2] < 1.0
            || keys[3] <= 0.0
            || keys[first * 4..end * 4]
                .as_chunks::<8>()
                .0
                .iter()
                .any(|track| {
                    track[3] >= track[4]
                        || track[0] < end as f32
                        || track[0] >= track[1]
                        || track[1] >= track[2]
                        || track[2] > rows as f32
                        || (keys[6] == -1. && !valid_rotation(&keys, track[2], track[6]))
                        || track[..3].iter().any(|i| i.fract() != 0.0)
                })
        {
            return Err("Invalid effect tracks".into());
        }
        let point = |v: Value| {
            deserialize::from_value::<[f32; 3]>(v)
                .map(|p| Vec3::from(p) * keys[3])
                .map_err(|e| e.to_string())
        };
        let min = point(effect["min"].take())?;
        let max = point(effect["max"].take())?;
        if !min.is_finite() || !max.is_finite() || min.cmpgt(max).any() {
            return Err("Invalid effect bounds".into());
        }
        Some(Aabb::from_min_max(min, max))
    } else {
        None
    };
    Ok((keys, count.max(1), bounds, blend))
}

fn valid_rotation(keys: &[f32], start: f32, end: f32) -> bool {
    if end <= start || end > (keys.len() / 4) as f32 || end.fract() != 0. || start.fract() != 0. {
        return false;
    }
    let (samples, tail) = keys[start as usize * 4..end as usize * 4].as_chunks::<8>();
    let mut last = f32::NEG_INFINITY;
    tail.is_empty()
        && samples.iter().all(|row| {
            let ok = row[4] > last && (Vec4::from_slice(row).length() - 1.).abs() < 1e-4;
            last = row[4];
            ok
        })
}
