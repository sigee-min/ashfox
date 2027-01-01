//! Renderer-free Bevy 0.20.1 masked actor layer blending and deterministic cue delivery.
//!
//! One actor tick advances all incoming layer cursors, cues, travel and graph weights.
//! - Masks bind ordered joint selections to named playback slots. An exclusive action
//!   may temporarily own the pose and cue clock.
//! - One immutable `Handle<AnimationGraph>` is shared per `(archetype, clip_set)` in
//!   [`AshfoxGraphCache`]; handles are released when unused or unloaded.
//! - Cues follow `CueAuthority::Incoming`, retain time across wraps and multi-loop ticks,
//!   reconcile active windows, and trigger [`AshfoxAnimationCue`] via observers.
//! - [`AshfoxSet::SocketSync`] parents equipment before animation. Live controls and grip IK
//!   precede transform propagation. Observers read the resulting global socket frames.

use ashfox_bevy_foundation::{AshfoxSet, AshfoxSoundSet, configure_ashfox_sets};
pub use ashfox_pose as evaluation;
use bevy::animation::AnimationPlugin;
use bevy::app::{AnimationSystems, App, Plugin, PostUpdate, Update};
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::transform::TransformSystems;

mod actor;
mod cues;
mod cursor;
#[cfg(feature = "client")]
pub mod gltf;
mod graph;
mod pose;
mod schema;
mod sockets;
mod state;
mod travel;

pub use actor::{AshfoxAnimationActor, FixedActor, FixedCues, FixedPose, install_fixed};
pub use cues::{
    AshfoxAnimationCue, CueAuthority, CueEdge, CueKind, CuePayload, CuePosition, CueReason,
    CueRecord, CueSemantic, CueValue, PendingCues,
};
pub use cursor::{CrowdAction, CrowdMember, PlaybackCursor};
pub use graph::{AshfoxGraphCache, GraphCacheKey, SharedActorGraph, shared_actor_graph_handle};
pub use pose::{LiveChannels, PoseControls, Reaction};
pub use schema::{
    ActorLayer, ActorLifecycleState, AnimationError, ClipMode, ClipSpec, JointBinding, JointDef,
    LayerState, MotionPurpose, PlayOptions, PoseBlend, PoseMask, SkeletonSchema,
};
pub use sockets::{AshfoxSocketAttachment, AshfoxSocketMap, AshfoxSocketMetadata};
pub use state::AshfoxStateBinding;
pub use travel::{LocalTravel, TravelCurve};

/// Registers Ashfox masked actor animation and socket sync on Bevy 0.20.1.
#[derive(Default)]
pub struct AshfoxAnimationPlugin;

impl Plugin for AshfoxAnimationPlugin {
    fn build(&self, app: &mut App) {
        configure_ashfox_sets(app);
        if !app.is_plugin_added::<AnimationPlugin>() {
            app.add_plugins(AnimationPlugin);
        }
        #[cfg(feature = "client")]
        gltf::install(app);
        app.init_resource::<AshfoxGraphCache>()
            .init_resource::<PendingCues>()
            .add_systems(
                PostUpdate,
                pose::sample::<false>
                    .after(AnimationSystems)
                    .before(TransformSystems::Propagate),
            )
            .add_systems(
                PostUpdate,
                cues::dispatch_cues.in_set(AshfoxSoundSet::Request),
            )
            .add_systems(
                Update,
                actor::sync_actor_animations.in_set(AshfoxSet::AnimationSync),
            )
            .add_systems(
                Update,
                sockets::sync_actor_sockets.in_set(AshfoxSet::SocketSync),
            )
            .add_observer(actor::on_actor_removed)
            .add_observer(sockets::detach);
    }
}
