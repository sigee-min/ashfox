//! Scene-local players share a graph for the lifetime of their model. The world clock
//! and placement determine the pose even on the frame a room comes back into range.
use ashfox_bevy_look::render::AshfoxLookCamera;
use bevy::animation::graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex};
use bevy::animation::{AnimatedBy, AnimationPlayer, AnimationTargetId};
use bevy::asset::{AssetId, Assets, Handle};
use bevy::ecs::system::EntityCommands;
use bevy::gltf::{Gltf, GltfAssetLabel, GltfExtras};
use bevy::mesh::skinning::SkinnedMesh;
use bevy::prelude::*;
use bevy::world_serialization::WorldAssetRoot;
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
        let extras = &doc["animations"][0]["extras"];
        let duration = extras["ashfoxDurationSeconds"].as_f64()? as f32;
        let mut anchors = doc["nodes"]
            .as_array()?
            .iter()
            .filter_map(|n| n["extras"]["ashfox"]["hooks"]["anchors"].as_array())
            .flatten();
        if duration <= 0.
            || anchors
                .any(|a| a["schema"] == "std.toggle_light" && a["props"]["default_on"] == false)
        {
            return None;
        }
        Some(Self {
            duration,
            looping: extras["ashfoxLoop"] == "loop",
        })
    }

    pub(super) fn bind(self, model: &Gltf, graphs: &mut Assets<AnimationGraph>) -> Option<Clip> {
        Some(self.graph(model.animations.first()?.clone(), graphs))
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
    time: Res<Time>,
    camera: Query<&GlobalTransform, With<AshfoxLookCamera>>,
    children: Query<&Children>,
    mut props: Query<(Entity, &GlobalTransform, &mut Placed)>,
    mut players: Query<&mut AnimationPlayer>,
    mut targets: Query<&mut Transform, With<AnimationTargetId>>,
) {
    let Some(eye) = camera.iter().next() else {
        return;
    };
    for (root, at, mut prop) in &mut props {
        let prop = &mut *prop;
        let clip = &prop.clip;
        if eye.translation().distance_squared(at.translation()) > 32. * 32. {
            if let Some(binding) = prop.binding.take() {
                for entity in binding.players {
                    if let Ok(mut player) = players.get_mut(entity) {
                        player.stop(clip.node);
                    }
                }
                for (entity, rest) in binding.rest {
                    if let Ok(mut target) = targets.get_mut(entity) {
                        *target = rest;
                    }
                }
            }
            continue;
        }
        if prop.binding.is_none() {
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
                if let Ok(target) = targets.get(child) {
                    binding.rest.push((child, *target));
                }
            }
            if binding.players.is_empty() {
                continue;
            }
            prop.binding = Some(binding);
        }
        let duration = clip.timing.duration;
        let seek = if clip.timing.looping {
            ((time.elapsed_secs_f64() / f64::from(duration) + f64::from(prop.phase)).fract() as f32)
                * duration
        } else {
            time.elapsed_secs().min(duration)
        };
        for &entity in &prop.binding.as_ref().unwrap().players {
            if let Ok(mut player) = players.get_mut(entity) {
                player.play(clip.node).pause().set_seek_time(seek);
            }
        }
    }
}
