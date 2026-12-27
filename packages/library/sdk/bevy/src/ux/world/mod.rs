//! Per-view world HUD. Feed one committed interaction snapshot and the active camera.
mod projection;
use super::focus::InputFocus;
use crate::{
    AshfoxInstance, InteractionAction, InteractionCommand, InteractionFocus, InteractionPhase,
    InteractionStatus, InteractionStep, Interactions,
};
pub use projection::*;

/// Host assessment of support, footprint and collision for this pose.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PlacementVerdict {
    /// Show the check.
    Valid,
    /// Show the cross.
    Denied,
    /// Show the hourglass.
    Pending,
}
/// Grid pivot at the centre of the local bottom face.
#[derive(Clone, Copy)]
pub struct WorldPlacement {
    /// Absolute block coordinates.
    pub cell: [i32; 3],
    /// Positive quarter turns about Y.
    pub turns: u8,
    /// Current authoritative assessment.
    pub verdict: PlacementVerdict,
}
/// Spawn the real mesh in block units with a shared translucent material
/// for the verdict. No spatial instance, gameplay handle or shadow pass.
#[cfg(feature = "client")]
pub fn placement_ghost(
    mesh: bevy::prelude::Handle<bevy::prelude::Mesh>,
    material: bevy::prelude::Handle<bevy::prelude::StandardMaterial>,
    proposal: WorldPlacement,
    block_meters: f32,
) -> impl bevy::prelude::Bundle {
    use bevy::prelude::*;
    (
        Mesh3d(mesh),
        MeshMaterial3d(material),
        placement_pose(proposal, block_meters),
        bevy::light::NotShadowCaster,
    )
}

/// Align a model root to the same grid pivot as a single-mesh preview.
#[cfg(feature = "client")]
pub fn placement_pose(proposal: WorldPlacement, block_meters: f32) -> bevy::prelude::Transform {
    use bevy::prelude::*;
    let [x, y, z] = proposal.cell;
    let mut pose = Transform::from_xyz(x as f32 + 0.5, y as f32, z as f32 + 0.5);
    pose.translation *= block_meters;
    pose.scale = Vec3::splat(block_meters);
    pose.rotate_y(f32::from(proposal.turns % 4) * std::f32::consts::FRAC_PI_2);
    pose
}
/// Host bindings and hold clock.
pub struct WorldAction<'a> {
    /// Current input glyph.
    pub glyph: &'a str,
    /// Localized action.
    pub verb: &'a str,
    /// Routed press this step.
    pub pressed: bool,
    /// Host fraction. None on release or cancellation.
    pub progress: Option<f64>,
    /// Exact proposed pose and assessment, when placing.
    pub placement: Option<WorldPlacement>,
}
/// Sprite bindings for the current focus.
pub struct PromptView<'a> {
    /// Current glyph.
    pub glyph: &'a str,
    /// Localized verb.
    pub verb: &'a str,
    /// Value for the harvest ring.
    pub ring: Option<f64>,
    /// Preview, including denied or pending poses.
    pub placement: Option<WorldPlacement>,
}
/// One use intent, consumed once.
pub struct WorldUse {
    /// Submit to the next interaction step.
    pub command: InteractionCommand,
    /// Recheck this exact pose inside the permission predicate.
    pub placement: Option<WorldPlacement>,
}
fn same(a: &AshfoxInstance, b: &AshfoxInstance) -> bool {
    a.key == b.key && a.owner == b.owner
}
/// One actor's transient prompt.
#[derive(Default)]
pub struct WorldPrompt {
    current: Option<WorldUse>,
    holding: bool,
}
impl WorldPrompt {
    /// Supply the current actor's focus from Interactions::step, or None on
    /// loss or eviction. Use the same targets and permission as the step.
    pub fn present<'a>(
        &mut self,
        input: &InputFocus,
        interactions: &Interactions,
        step: &InteractionStep<'_>,
        focus: Option<&InteractionFocus>,
        sequence: u64,
        action: WorldAction<'a>,
    ) -> Option<PromptView<'a>> {
        let old = self.current.take();
        let f = focus.filter(|f| input.playing() && f.phase != InteractionPhase::Exit)?;
        let state = interactions.state(&f.target)?;
        let item = step.targets.iter().find(|t| same(&t.target, &f.target))?;
        if state.moving || item.occupied || (item.exclusive && state.active) {
            return None;
        }
        let command = InteractionCommand {
            target: f.target.clone(),
            actor: f.actor.clone(),
            expected_revision: state.revision,
            action: InteractionAction::Use,
            sequence,
        };
        let continuing = old.as_ref().is_some_and(|u| {
            same(&u.command.actor, &f.actor)
                && same(&u.command.target, &f.target)
                && u.command.expected_revision == state.revision
        });
        if (old.is_some() && !continuing && f.phase == InteractionPhase::Stay)
            || !(step.permit)(&command)
        {
            return None;
        }
        self.current = Some(WorldUse {
            command,
            placement: action.placement,
        });
        self.holding =
            action.progress.is_some() && (action.pressed || (continuing && self.holding));
        Some(PromptView {
            glyph: action.glyph,
            verb: action.verb,
            ring: action
                .progress
                .filter(|_| self.holding)
                .map(|v| v.clamp(0., 1.)),
            placement: action.placement,
        })
    }
    /// Bind live edits at submit. Today run Interactions::step with this
    /// command and current targets, granting only on acceptance.
    pub fn commit(
        &mut self,
        input: &InputFocus,
        submit: impl FnOnce(WorldUse) -> InteractionStatus,
    ) -> InteractionStatus {
        let Some(request) = self.current.take().filter(|_| input.playing()) else {
            return InteractionStatus::Stale;
        };
        match request.placement.map(|p| p.verdict) {
            Some(PlacementVerdict::Pending) => InteractionStatus::Busy,
            Some(PlacementVerdict::Denied) => InteractionStatus::Denied,
            _ => submit(request),
        }
    }
}
