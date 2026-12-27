//! Call Interactions::step once per EntityTick after motor resolution and before
//! dispatch. Pass all live nearby targets, views and capsule chords in stable
//! order. Grant only on an accepted use after the step, never inside permission.
use super::SpatialReader;
use crate::foundation::regional::{
    LeafMotion, RegionalLeaf,
    spatial::{
        Instance, Layer, Path, Probe, SpatialAllowance, SpatialQuery, SpatialScratch, SpatialWorld,
        StructurePose,
    },
};
use crate::{AshfoxInstance, AssetKey};
use bevy::{math::DVec3 as V, prelude::Resource};
use std::collections::BTreeMap;
mod sweep;

/// How an obstructed motion ends.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Obstruction {
    /// Remain at the last safe pose until another use.
    Stop,
    /// Return towards the previous endpoint.
    Reverse,
}
/// An authored placement binding in absolute metres.
pub struct InteractionLeaf {
    /// Stable placement id.
    pub placement: String,
    /// Local frame id.
    pub id: String,
    /// Rest pivot in world metres.
    pub pivot: V,
    /// Signed world unit axis for rotation or world displacement per grid sixteenth.
    pub axis: V,
    /// Scalar convention.
    pub motion: LeafMotion,
    /// Last committed scalar on registration.
    pub initial: f64,
    /// Inactive endpoint.
    pub closed: f64,
    /// Active endpoint.
    pub open: f64,
    /// Positive scalar travel per fixed tick.
    pub step: f64,
    /// Response to a blocked sweep.
    pub obstruction: Obstruction,
}
impl InteractionLeaf {
    /// Bind the sweep to a decoded placement. Set initial on restoration.
    pub fn bind(
        instance: &Instance<'_>,
        spec: &RegionalLeaf,
        block_meters: f64,
        closed: f64,
        open: f64,
        step: f64,
        obstruction: Obstruction,
    ) -> Option<Self> {
        let pivot = instance
            .root
            .point(instance.body.frames.get(&spec.id)?.pos.into());
        let mut axis =
            bevy::math::DMat3::from_cols_array_2d(&instance.root.basis) * V::from(spec.axis);
        if spec.motion == LeafMotion::Slide {
            axis *= block_meters / 16.;
        }
        Some(Self {
            placement: instance.id.clone(),
            id: spec.id.clone(),
            pivot,
            axis,
            motion: spec.motion,
            initial: spec.rest,
            closed,
            open,
            step,
            obstruction,
        })
    }
}
/// Game-defined use point. Replace the owner on a new lifetime.
pub struct Interactable {
    /// Stable generation handle.
    pub target: AshfoxInstance,
    /// Use point in absolute metres.
    pub point: V,
    /// Game-provided prompt.
    pub prompt: String,
    /// Another activity prevents use.
    pub occupied: bool,
    /// Remove from discovery after the first successful use.
    pub exclusive: bool,
    /// Optional moving binding.
    pub leaf: Option<InteractionLeaf>,
    /// Optional clearance cast evaluated after all poses.
    pub passage: Option<SpatialQuery>,
}
/// One actor looking for a use point.
pub struct InteractionView {
    /// Live generation.
    pub actor: AshfoxInstance,
    /// Sight origin.
    pub eye: V,
    /// Look direction.
    pub forward: V,
    /// Maximum distance in metres.
    pub reach: f64,
    /// Cosine cutoff for facing.
    pub min_cosine: f64,
}
/// A resolved moving capsule.
pub struct InteractionBody {
    /// Previous centre.
    pub from: V,
    /// Current centre.
    pub to: V,
    /// Centre to one cap.
    pub axis: V,
    /// Radius in metres.
    pub radius: f64,
}
/// Intent supplied by the host.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum InteractionAction {
    /// Read state without changing it.
    Inspect,
    /// Request a transition.
    Use,
}
/// Ordered command scoped to both generations.
#[derive(Clone)]
pub struct InteractionCommand {
    /// Sender.
    pub actor: AshfoxInstance,
    /// Recipient.
    pub target: AshfoxInstance,
    /// Positive and increasing per actor generation.
    pub sequence: u64,
    /// Observed target revision.
    pub expected_revision: u64,
    /// Requested operation.
    pub action: InteractionAction,
}
/// Authoritative state after a transition.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct InteractionState {
    /// Target version.
    pub revision: u64,
    /// Requested endpoint or exclusive claim.
    pub active: bool,
    /// A step is pending.
    pub moving: bool,
    /// Last sweep was obstructed.
    pub blocked: bool,
    /// Committed scalar.
    pub value: f64,
    /// Version shared with lighting, rendering and spatial queries.
    pub placement_revision: Option<u64>,
    /// The supplied passage was clear.
    pub traversable: bool,
}
/// Result of a single command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InteractionStatus {
    /// Authority granted the action.
    Accepted,
    /// Permission or discovery failed.
    Denied,
    /// A motion or claim owns this target.
    Busy,
    /// Duplicate, missing generation or wrong revision.
    Stale,
}
/// One ordered response.
pub struct InteractionResult {
    /// Original identity.
    pub command: InteractionCommand,
    /// Decision.
    pub status: InteractionStatus,
    /// Final state after all placement writes and clearance casts.
    pub state: Option<InteractionState>,
}
/// Focus lifetime.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InteractionPhase {
    /// New target.
    Enter,
    /// Still looking at this target.
    Stay,
    /// No longer eligible.
    Exit,
}
/// One actor's selected use point.
#[derive(Clone)]
pub struct InteractionFocus {
    /// Viewer.
    pub actor: AshfoxInstance,
    /// Selected handle.
    pub target: AshfoxInstance,
    /// Transition.
    pub phase: InteractionPhase,
    /// Host text.
    pub prompt: String,
}
/// One fixed interval.
pub struct InteractionStep<'a> {
    /// Entity tick.
    pub tick: u64,
    /// Live viewers.
    pub views: &'a [InteractionView],
    /// Nearby live use points.
    pub targets: &'a [Interactable],
    /// All occupants of the swept region.
    pub bodies: &'a [InteractionBody],
    /// Ordered host requests.
    pub commands: &'a [InteractionCommand],
    /// Side effect free permission.
    pub permit: &'a dyn Fn(&InteractionCommand) -> bool,
}
/// Events ready to dispatch.
pub struct InteractionEvents {
    /// Fixed tick.
    pub tick: u64,
    /// Exits followed by current selections.
    pub focus: Vec<InteractionFocus>,
    /// Responses in command order.
    pub results: Vec<InteractionResult>,
}
type Key = (AssetKey, u64);
fn key(handle: &AshfoxInstance) -> Key {
    (handle.key.clone(), handle.owner)
}
fn same(a: &AshfoxInstance, b: &AshfoxInstance) -> bool {
    a.key == b.key && a.owner == b.owner
}

fn score(w: &mut SpatialReader<'_>, view: &InteractionView, item: &Interactable) -> Option<f64> {
    let v = item.point - view.eye;
    let distance = v.length();
    let facing = v.try_normalize()?.dot(view.forward.try_normalize()?);
    if !(distance <= view.reach && facing >= view.min_cosine) {
        return None;
    }
    let ray = w.world.query(
        &SpatialQuery {
            origin: view.eye.into(),
            probe: Probe::Point,
            path: Path::Cast {
                direction: (v / distance).into(),
                travel: distance,
            },
            exclude: Some(view.actor.key.to_string()),
            limit: 16,
            layers: Some(vec![
                Layer::Terrain,
                Layer::Bridge,
                Layer::Model,
                Layer::Structure,
                Layer::Door,
            ]),
        },
        w.scratch,
        w.allowance,
    );
    let own = ray.hits.first().is_some_and(|h| match &item.leaf {
        Some(l) => h.entity.as_ref() == l.placement && h.frame.as_deref() == Some(&l.id),
        None => h.entity.as_ref() == item.target.key.as_str(),
    });
    if ray.status != "miss" && !(ray.status == "hit" && own) {
        return None;
    }
    Some(((4. * facing - distance / view.reach) * 10000. + 0.5).floor())
}

/// One interaction owner per world.
#[derive(Resource, Default)]
pub struct Interactions {
    tick: u64,
    slots: BTreeMap<Key, InteractionState>,
    focus: Vec<InteractionFocus>,
    sequences: BTreeMap<Key, u64>,
}
impl Interactions {
    /// Read settled target state and per-actor replay watermarks.
    pub fn settled<'a>(
        &self,
        actors: impl Iterator<Item = &'a AshfoxInstance>,
    ) -> Option<(Vec<crate::DeltaInteraction>, Vec<crate::DeltaSequence>)> {
        let mut states = Vec::new();
        for ((id, _), s) in &self.slots {
            if s.moving {
                return None;
            }
            if s.revision > 0 {
                states.push(crate::DeltaInteraction {
                    id: id.to_string(),
                    revision: s.revision,
                    active: s.active,
                    blocked: s.blocked,
                    value: s.value,
                })
            }
        }
        let seq = actors
            .filter_map(|a| {
                Some(crate::DeltaSequence {
                    id: a.key.to_string(),
                    sequence: *self.sequences.get(&key(a))?,
                })
            })
            .collect();
        Some((states, seq))
    }

    /// Rebuild leaf bindings on an isolated spatial world, without granting use.
    pub fn hydrate(
        &mut self,
        world: &mut SpatialWorld,
        scratch: &mut SpatialScratch,
        allowance: &mut SpatialAllowance,
        targets: &[Interactable],
        actors: &BTreeMap<String, AshfoxInstance>,
        doc: &crate::DeltaDocument,
    ) -> Option<()> {
        if self.tick != 0 || !self.slots.is_empty() {
            return None;
        }
        let by_id: BTreeMap<_, _> = targets.iter().map(|t| (t.target.key.as_str(), t)).collect();
        for row in &doc.interactions {
            if let Some(l) = &by_id.get(row.id.as_str())?.leaf {
                world.pose_leaf(StructurePose {
                    placement: &l.placement,
                    leaf: &l.id,
                    value: row.value,
                    expected_revision: world.leaf_revision(&l.placement)?,
                    generation: world.revision().generation,
                })?;
            }
        }
        self.sync(world, targets);
        for row in &doc.interactions {
            let item = by_id.get(row.id.as_str())?;
            let s = self.slots.get_mut(&key(&item.target))?;
            s.revision = row.revision;
            s.active = row.active;
            s.blocked = row.blocked;
            s.value = row.value;
            s.traversable = item
                .passage
                .as_ref()
                .is_some_and(|p| world.query(p, scratch, allowance).status == "miss");
        }
        for seq in &doc.sequences {
            self.sequences
                .insert(key(actors.get(&seq.id)?), seq.sequence);
        }
        self.tick = doc.tick;
        Some(())
    }
    /// Read the final sample after the placement and clearance updates.
    pub fn state(&self, target: &AshfoxInstance) -> Option<InteractionState> {
        self.slots.get(&key(target)).copied()
    }
    fn sync(&mut self, world: &SpatialWorld, targets: &[Interactable]) {
        let mut live = BTreeMap::new();
        for item in targets {
            let old = self.state(&item.target);
            let mut state = old.unwrap_or_default();
            if let Some(l) = &item.leaf {
                let Some(rev) = world.leaf_revision(&l.placement) else {
                    continue;
                };
                if l.step <= 0.
                    || ![l.step, l.open, l.closed, l.initial]
                        .into_iter()
                        .all(f64::is_finite)
                    || !l.pivot.is_finite()
                    || !l.axis.is_finite()
                    || (l.motion == LeafMotion::Hinge
                        && (l.axis.length_squared() - 1.).abs() > 1e-10)
                    || old.is_some_and(|o| o.placement_revision != Some(rev))
                {
                    continue;
                }
                if old.is_none() {
                    state.placement_revision = Some(rev);
                    state.value = l.initial;
                    state.active = l.initial == l.open;
                }
            }
            live.insert(key(&item.target), state);
        }
        self.slots = live;
    }
    fn discover(
        &mut self,
        w: &mut SpatialReader<'_>,
        input: &InteractionStep<'_>,
    ) -> Vec<InteractionFocus> {
        use InteractionPhase::*;
        let mut next = Vec::new();
        for v in input.views {
            let old = self.focus.iter().find(|f| same(&f.actor, &v.actor));
            let mut best = f64::NEG_INFINITY;
            let mut chosen = None;
            for item in input.targets {
                let Some(state) = self.state(&item.target) else {
                    continue;
                };
                if item.exclusive && state.active {
                    continue;
                }
                let Some(score) = score(w, v, item) else {
                    continue;
                };
                let stay = old.is_some_and(|f| same(&f.target, &item.target));
                let rank = score + if stay { 300. } else { 0. };
                if rank <= best {
                    continue;
                }
                best = rank;
                chosen = Some(InteractionFocus {
                    actor: v.actor.clone(),
                    target: item.target.clone(),
                    phase: if stay { Stay } else { Enter },
                    prompt: item.prompt.clone(),
                });
            }
            next.extend(chosen);
        }
        let mut events = std::mem::replace(&mut self.focus, next);
        events.retain_mut(|f| {
            f.phase = Exit;
            !self
                .focus
                .iter()
                .any(|n| n.phase == Stay && same(&f.actor, &n.actor))
        });
        events.extend(self.focus.iter().cloned());
        events
    }
    fn resolve(
        &mut self,
        c: &InteractionCommand,
        input: &InteractionStep<'_>,
    ) -> InteractionStatus {
        use InteractionStatus::*;
        let sequence = self.sequences.entry(key(&c.actor)).or_default();
        if c.sequence <= *sequence {
            return Stale;
        }
        *sequence = c.sequence;
        let Some(state) = self.slots.get_mut(&key(&c.target)) else {
            return Stale;
        };
        if c.expected_revision != state.revision {
            return Stale;
        }
        if !self
            .focus
            .iter()
            .any(|f| same(&f.actor, &c.actor) && same(&f.target, &c.target))
        {
            return Denied;
        }
        let item = input
            .targets
            .iter()
            .find(|item| same(&item.target, &c.target))
            .unwrap();
        let enable = c.action == InteractionAction::Use;
        if enable && (item.occupied || state.moving || item.exclusive && state.active) {
            return Busy;
        }
        if !(input.permit)(c) {
            return Denied;
        }
        if enable {
            state.revision += 1;
            if !state.blocked {
                state.active = !state.active;
            }
            state.moving = item.leaf.is_some();
            state.blocked = false;
        }
        Accepted
    }
    fn motion(
        &mut self,
        world: &mut SpatialWorld,
        scratch: &mut SpatialScratch,
        allowance: &mut SpatialAllowance,
        input: &InteractionStep<'_>,
    ) {
        for item in input.targets {
            let Some(l) = &item.leaf else { continue };
            let id = key(&item.target);
            let Some(s) = self.slots.get_mut(&id).filter(|s| s.moving) else {
                continue;
            };
            let goal = if s.active { l.open } else { l.closed };
            let delta = goal - s.value;
            s.revision += 1;
            if delta == 0. {
                s.moving = false;
                s.blocked = false;
                continue;
            }
            let value = if delta.abs() <= l.step {
                goal
            } else {
                s.value + delta.signum() * l.step
            };
            let mut reader = SpatialReader {
                world,
                scratch,
                allowance,
            };
            s.blocked = input
                .bodies
                .iter()
                .any(|b| sweep::blocked(&mut reader, l, value - s.value, b));
            if s.blocked {
                s.moving = l.obstruction == Obstruction::Reverse;
                if s.moving {
                    s.active = !s.active;
                }
                continue;
            }
            let pose = StructurePose {
                placement: &l.placement,
                generation: world.revision().generation,
                leaf: &l.id,
                expected_revision: world.leaf_revision(&l.placement).unwrap(),
                value,
            };
            let Some(rev) = world.pose_leaf(pose) else {
                self.slots.remove(&id);
                continue;
            };
            s.placement_revision = Some(rev);
            s.value = value;
            s.moving = value != goal;
        }
        for item in input.targets {
            let Some(s) = self.slots.get_mut(&key(&item.target)) else {
                continue;
            };
            let traversable = item
                .passage
                .as_ref()
                .is_some_and(|q| world.query(q, scratch, allowance).status == "miss");
            let rev = item
                .leaf
                .as_ref()
                .and_then(|l| world.leaf_revision(&l.placement));
            if s.traversable != traversable || s.placement_revision != rev {
                s.traversable = traversable;
                s.placement_revision = rev;
                s.revision += 1;
            }
        }
    }
    /// Advance once, ignoring repeated or out-of-order ticks.
    pub fn step(
        &mut self,
        world: &mut SpatialWorld,
        scratch: &mut SpatialScratch,
        allowance: &mut SpatialAllowance,
        input: InteractionStep<'_>,
    ) -> Option<InteractionEvents> {
        if input.tick <= self.tick {
            return None;
        }
        self.tick = input.tick;
        self.sync(world, input.targets);
        let focus = self.discover(
            &mut SpatialReader {
                world,
                scratch,
                allowance,
            },
            &input,
        );
        let mut results: Vec<_> = input
            .commands
            .iter()
            .map(|c| InteractionResult {
                command: c.clone(),
                status: self.resolve(c, &input),
                state: None,
            })
            .collect();
        self.motion(world, scratch, allowance, &input);
        for result in &mut results {
            result.state = self.state(&result.command.target);
            if result.state.is_none() {
                result.status = InteractionStatus::Stale;
            }
        }
        Some(InteractionEvents {
            tick: self.tick,
            focus,
            results,
        })
    }
}
