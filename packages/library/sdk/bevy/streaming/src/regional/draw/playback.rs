//! Scene-local players share a graph for the lifetime of their model. The world clock
//! and placement determine the pose even on the frame a room comes back into range.
use ashfox_bevy_foundation::regional::RegionalTarget;
use ashfox_bevy_look::{
    impact_lights::{FixtureCaster, LightInstance, LightOwnerId},
    interiors::{FixtureSurface, RoomLighting},
    render::AshfoxLookCamera,
};
use bevy::animation::graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex};
use bevy::animation::{AnimatedBy, AnimationPlayer, AnimationTargetId};
use bevy::asset::{AssetId, Assets, Handle};
use bevy::ecs::system::EntityCommands;
use bevy::gltf::{Gltf, GltfAssetLabel, GltfExtras};
use bevy::gltf::{GltfMesh, GltfNode, GltfSkin};
use bevy::mesh::skinning::SkinnedMesh;
use bevy::prelude::*;
use bevy::world_serialization::WorldAssetRoot;
use bevy::world_serialization::WorldInstanceReady;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Copy)]
pub(super) struct Timing {
    duration: f32,
    looping: bool,
}

impl Timing {
    // Bevy imports the curves, but doesn't retain animation extras.
    pub(super) fn read(glb: &[u8]) -> Option<Self> {
        let n = u32::from_le_bytes(glb.get(12..16)?.try_into().ok()?) as usize;
        let json = glb.get(20..20 + n)?;
        if !json.windows(12).any(|w| w == b"\"animations\"") {
            return None;
        }
        let doc: Value = serde_json::from_slice(json).ok()?;
        // An embedded occurrence owns its clip through structures(), even when it is first.
        if doc["nodes"]
            .as_array()?
            .iter()
            .any(|n| n["extras"]["ashfoxProp"]["clip"] == 0)
        {
            return None;
        }
        let [animation] = doc["animations"].as_array()?.as_slice() else {
            return None;
        };
        let extras = &animation["extras"];
        let duration = extras["ashfoxDurationSeconds"].as_f64()? as f32;
        if duration <= 0. {
            return None;
        }
        Some(Self {
            duration,
            looping: extras["ashfoxLoop"] == "loop",
        })
    }

    pub(super) fn bind(self, model: &Gltf, graphs: &mut Assets<AnimationGraph>) -> Option<Clip> {
        let [animation] = model.animations.as_slice() else {
            return None;
        };
        Some(self.graph(animation.clone(), graphs))
    }
    fn graph(self, asset: Handle<AnimationClip>, graphs: &mut Assets<AnimationGraph>) -> Clip {
        let source = asset.id();
        let (graph, node) = AnimationGraph::from_clip(asset);
        Clip {
            source,
            graph: graphs.add(graph),
            node,
            timing: self,
        }
    }
}

#[derive(Clone)]
pub(super) struct Clip {
    source: AssetId<AnimationClip>,
    graph: Handle<AnimationGraph>,
    node: AnimationNodeIndex,
    timing: Timing,
}

impl Clip {
    pub(super) fn place(&self, entity: &mut EntityCommands, id: &str, slot: usize) {
        let seed = id
            .bytes()
            .chain((slot as u64).to_le_bytes())
            .fold(2166136261u32, |hash, b| {
                (hash ^ u32::from(b)).wrapping_mul(16777619)
            });
        entity.insert(Placed {
            clip: self.clone(),
            phase: seed as f32 / 4294967296.,
            binding: None,
        });
    }
}

#[derive(Component)]
pub(crate) struct Placed {
    clip: Clip,
    phase: f32,
    binding: Option<Binding>,
}

struct Binding {
    players: Vec<Entity>,
    rest: Vec<(Entity, Transform)>,
}

#[derive(serde::Deserialize)]
struct Occurrence {
    clip: usize,
    duration: f32,
    looping: bool,
}

/// Bevy initially binds every glTF target to its top-level player. Retarget just this
/// occurrence to its own player, retaining the shared clip and native target IDs.
pub(crate) fn structures(
    mut commands: Commands,
    server: Res<AssetServer>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
    added: Query<(Entity, &GltfExtras, &Transform), Added<GltfExtras>>,
    (parents, children): (Query<&ChildOf>, Query<&Children>),
    skins: Query<(&ChildOf, &SkinnedMesh), Added<SkinnedMesh>>,
    (scenes, existing): (Query<&WorldAssetRoot>, Query<&Placed>),
) {
    // glTF puts skins at scene level. Recover occurrence visibility through the first joint.
    for (node, skin) in &skins {
        let Some(&joint) = skin.joints.first() else {
            continue;
        };
        let mut owner = joint;
        for ancestor in parents.iter_ancestors(joint) {
            if added.get(ancestor).is_ok_and(|(_, extra, _)| {
                serde_json::from_str::<Value>(&extra.value)
                    .is_ok_and(|v| v["ashfoxRole"] == "interior_props")
            }) {
                commands.entity(node.parent()).insert(ChildOf(owner));
                break;
            }
            owner = ancestor;
        }
    }
    let mut shared: Option<HashMap<_, _>> = None;
    for (root, extra, place) in &added {
        if !extra.value.contains("\"ashfoxProp\"") {
            continue;
        }
        #[derive(serde::Deserialize)]
        struct Extras {
            #[serde(rename = "ashfoxProp")]
            prop: Occurrence,
        }
        let Ok(Extras { prop }) = serde_json::from_str(&extra.value) else {
            continue;
        };
        let Some(path) = parents
            .iter_ancestors(root)
            .find_map(|e| scenes.get(e).ok()?.0.path())
        else {
            continue;
        };
        let asset = server
            .load::<AnimationClip>(GltfAssetLabel::Animation(prop.clip).from_asset(path.clone()));
        let clips = shared.get_or_insert_with(|| {
            existing
                .iter()
                .map(|p| (p.clip.source, p.clip.clone()))
                .collect()
        });
        let clip = clips.entry(asset.id()).or_insert_with(|| {
            Timing {
                duration: prop.duration,
                looping: prop.looping,
            }
            .graph(asset, &mut graphs)
        });
        let mut entity = commands.entity(root);
        entity.insert(AnimationPlayer::default());
        let at = place.translation;
        let phase = at.dot(Vec3::new(0.7548777, 0.5698403, 0.438579));
        entity.insert(Placed {
            clip: clip.clone(),
            phase: phase.rem_euclid(1.),
            binding: None,
        });
        for child in children.iter_descendants::<Children>(root) {
            commands.entity(child).insert(AnimatedBy(root));
        }
    }
}

pub(crate) fn animate(
    mut commands: Commands,
    (time, clips): (Res<Time>, Res<Assets<AnimationClip>>),
    camera: Query<&GlobalTransform, With<AshfoxLookCamera>>,
    (children, attached): (Query<&Children>, Query<(), With<AnimatedBy>>),
    mut props: Query<(Entity, &GlobalTransform, &InheritedVisibility, &mut Placed)>,
    mut players: Query<&mut AnimationPlayer>,
    mut targets: Query<(&mut Transform, &AnimationTargetId)>,
) {
    let Some(eye) = camera.iter().next() else {
        return;
    };
    for (root, at, visible, mut prop) in &mut props {
        let prop = &mut *prop;
        let clip = &prop.clip;
        // Coarser resident tiles can contain the same placement as the shown tile.
        if !visible.get() || eye.translation().distance_squared(at.translation()) > 32. * 32. {
            if let Some(binding) = prop.binding.take() {
                for entity in binding.players {
                    if let Ok(mut player) = players.get_mut(entity) {
                        player.stop(clip.node);
                    }
                }
                for (entity, rest) in binding.rest {
                    if let Ok((mut target, _)) = targets.get_mut(entity) {
                        *target = rest;
                    }
                }
            }
            continue;
        }
        if prop.binding.is_none() {
            let Some(animation) = clips.get(clip.source) else {
                continue;
            };
            let mut binding = Binding {
                players: Vec::new(),
                rest: Vec::new(),
            };
            for child in std::iter::once(root).chain(children.iter_descendants::<Children>(root)) {
                if players.contains(child) {
                    commands
                        .entity(child)
                        .insert(AnimationGraphHandle(clip.graph.clone()));
                    binding.players.push(child);
                }
                if let Ok((target, id)) = targets.get(child)
                    && animation.curves_for_target(*id).is_some()
                {
                    binding.rest.push((child, *target));
                }
            }
            if binding.players.is_empty() {
                continue;
            }
            prop.binding = Some(binding);
        }
        let binding = prop.binding.as_ref().unwrap();
        // A clip with all its animated joints disconnected has nothing to sample.
        if !binding
            .rest
            .iter()
            .any(|(entity, _)| attached.contains(*entity))
        {
            for &entity in &binding.players {
                if let Ok(mut player) = players.get_mut(entity)
                    && player.is_playing_animation(clip.node)
                {
                    player.stop(clip.node);
                }
            }
            continue;
        }
        let duration = clip.timing.duration;
        let seek = if clip.timing.looping {
            ((time.elapsed_secs_f64() / f64::from(duration) + f64::from(prop.phase)).fract() as f32)
                * duration
        } else {
            time.elapsed_secs().min(duration)
        };
        for &entity in &binding.players {
            if let Ok(mut player) = players.get_mut(entity) {
                player.play(clip.node).pause().set_seek_time(seek);
            }
        }
    }
}

#[derive(Component)]
pub(super) struct Fixtures {
    pub file: Handle<Gltf>,
    pub building: Entity,
    pub fragment: Option<String>,
    pub targets: Vec<RegionalTarget>,
    pub caster: Option<(LightInstance, super::lamps::Exclusions)>,
}

#[derive(Component)]
pub(crate) struct Driven {
    building: Entity,
    source: usize,
    player: AnimatedBy,
    rest: Transform,
}

// A corner shared by controlled and ordinary triangles needs separate UVs.
// Split only that kind of primitive, once for all placements of the model.
fn surface_slots(
    shapes: &mut Assets<Mesh>,
    mesh: &Mesh3d,
    cuts: &[(usize, usize, usize)],
) -> Option<Vec<usize>> {
    let mut targets = Vec::new();
    for &(_, _, t) in cuts {
        if targets.last() != Some(&t) {
            targets.push(t);
        }
    }
    if !shapes
        .get(mesh.id())?
        .contains_attribute(Mesh::ATTRIBUTE_UV_1)
    {
        let mut shape = shapes.get_mut(mesh.id())?;
        let index = shape.indices()?;
        let mut corners = vec![[0., 0.]; index.len()];
        for &(start, count, t) in cuts {
            let slot = targets.binary_search(&t).unwrap() + 1;
            corners[start..start + count].fill([slot as f32, 0.]);
        }
        let mut uv = vec![[-1., 0.]; shape.count_vertices()];
        let shared = index.iter().zip(&corners).any(|(v, &slot)| {
            let previous = std::mem::replace(&mut uv[v], slot);
            previous[0] >= 0. && previous != slot
        });
        if shared {
            shape.duplicate_vertices();
            uv = corners;
        }
        shape.insert_attribute(Mesh::ATTRIBUTE_UV_1, uv);
    }
    Some(targets)
}

type FixtureAssets<'w> = (
    Res<'w, Assets<Gltf>>,
    Res<'w, Assets<GltfMesh>>,
    Res<'w, Assets<GltfSkin>>,
    Res<'w, Assets<GltfNode>>,
);

// Resolve GLB primitive and skin handles while the instance is still hidden.
pub(super) fn bind_fixtures(
    ready: On<WorldInstanceReady>,
    mut commands: Commands,
    (roots, lights): (Query<&Fixtures>, Query<&RoomLighting>),
    (files, parts, skins, nodes): FixtureAssets,
    mut shapes: ResMut<Assets<Mesh>>,
    (children, meshes): (Query<&Children>, Query<(&Mesh3d, Option<&SkinnedMesh>)>),
    (joints, parents): (Query<(&Transform, &AnimatedBy)>, Query<&ChildOf>),
) {
    let Ok(binding) = roots.get(ready.entity) else {
        return;
    };
    let building = binding.building;
    let owner = lights.get(building).ok();
    let Some(file) = files.get(&binding.file) else {
        return;
    };
    let mut ranges = HashMap::<_, Vec<_>>::new();
    let mut driven = HashMap::new();
    for (target, t) in binding.targets.iter().enumerate() {
        if t.fragment != binding.fragment {
            continue;
        }
        let source = owner.and_then(|room| room.source(target));
        for &[m, p, first, count] in &t.faces {
            let part = &parts
                .get(&file.meshes[m as usize])
                .expect("loaded mesh")
                .primitives[p as usize];
            ranges.entry(part.mesh.id()).or_default().push((
                first as usize,
                count as usize,
                target,
            ));
        }
        if let Some(source) = source {
            for &joint in &t.joints {
                driven.insert(file.nodes[joint as usize].id(), source);
            }
        }
    }
    // Match the imported entity chain to glTF nodes once, including unweighted parents.
    let mut parent_by_node = HashMap::new();
    if !driven.is_empty() {
        for handle in &file.nodes {
            if let Some(node) = nodes.get(handle) {
                for child in &node.children {
                    parent_by_node.insert(child.id(), handle.id());
                }
            }
        }
    }
    for child in children.iter_descendants::<Children>(ready.entity) {
        let Ok((mesh, skin)) = meshes.get(child) else {
            continue;
        };
        if let Some(owner) = owner
            && let Some(cuts) = ranges.get(&mesh.id())
        {
            let Some(targets) = surface_slots(&mut shapes, mesh, cuts) else {
                continue;
            };
            let sources = targets
                .into_iter()
                .map(|t| owner.source(t))
                .collect::<Vec<_>>();
            if sources.iter().any(Option::is_some) {
                commands
                    .entity(child)
                    .insert(FixtureSurface { building, sources });
            }
        }
        if let Some((instance, cuts)) = &binding.caster {
            for part in file.meshes.iter().filter_map(|handle| parts.get(handle)) {
                if let Some(p) = part.primitives.iter().find(|p| p.mesh.id() == mesh.id()) {
                    let key = (part.index, p.index);
                    if cuts.contains(key) {
                        bind_casters(
                            &mut commands,
                            child,
                            &mut shapes,
                            mesh,
                            instance.clone(),
                            key,
                            cuts,
                        );
                    }
                    break;
                }
            }
        }
        if driven.is_empty() {
            continue;
        }
        let Some(skin) = skin else { continue };
        let Some(original) = file
            .skins
            .iter()
            .filter_map(|s| skins.get(s))
            .find(|s| s.inverse_bind_matrices == skin.inverse_bindposes)
        else {
            continue;
        };
        for (node, &entity) in original.joints.iter().zip(&skin.joints) {
            let mut id = node.id();
            for entity in std::iter::once(entity).chain(parents.iter_ancestors(entity)) {
                if let Some(source) = driven.remove(&id)
                    && let Ok((&rest, &player)) = joints.get(entity)
                {
                    commands.entity(entity).insert(Driven {
                        building,
                        source,
                        player,
                        rest,
                    });
                }
                let Some(&parent) = parent_by_node.get(&id) else {
                    break;
                };
                id = parent;
            }
        }
    }
    commands.entity(ready.entity).remove::<Fixtures>();
}

pub(crate) fn switch_joints(
    mut commands: Commands,
    lights: Query<Ref<RoomLighting>>,
    added: Query<(), Added<Driven>>,
    mut joints: Query<(Entity, Ref<Driven>, &mut Transform, Option<&AnimatedBy>)>,
) {
    if added.is_empty() && !lights.iter().any(|light| light.is_changed()) {
        return;
    }
    for (entity, joint, mut transform, player) in &mut joints {
        let Ok(owner) = lights.get(joint.building) else {
            continue;
        };
        if !owner.is_changed() && !joint.is_added() {
            continue;
        }
        if owner.powered(joint.source) {
            if player.is_none() {
                commands.entity(entity).insert(joint.player);
            }
        } else if player.is_some() {
            commands.entity(entity).remove::<AnimatedBy>();
            *transform = joint.rest;
        }
    }
}

fn bind_casters(
    commands: &mut Commands,
    child: Entity,
    shapes: &mut Assets<Mesh>,
    mesh: &Mesh3d,
    instance: LightInstance,
    key: (usize, usize),
    cuts: &super::lamps::Exclusions,
) {
    let original = shapes.get(mesh.id()).expect("loaded primitive");
    let mut groups = std::collections::BTreeMap::<_, Vec<u32>>::new();
    if let Some(ix) = original.indices() {
        for (i, index) in ix.iter().enumerate() {
            groups
                .entry(cuts.owner(key, i))
                .or_default()
                .push(index as u32);
        }
    } else {
        for i in 0..original.count_vertices() {
            groups.entry(cuts.owner(key, i)).or_default().push(i as u32);
        }
    }
    if groups.len() == 1 {
        if let Some(Some(source)) = groups.keys().next() {
            commands
                .entity(child)
                .insert(FixtureCaster(LightOwnerId(instance, *source)));
        }
        return;
    }
    let original = original.clone();
    let mut root = commands.entity(child);
    while let Some((source, indices)) = groups.pop_last() {
        let part = shapes.add(
            original
                .clone()
                .with_inserted_indices(bevy::mesh::Indices::U32(indices)),
        );
        let mut entity = if groups.is_empty() {
            root.reborrow()
        } else {
            root.clone_and_spawn()
        };
        entity.insert(Mesh3d(part));
        if let Some(source) = source {
            entity.insert(FixtureCaster(LightOwnerId(instance.clone(), source)));
        }
    }
}
