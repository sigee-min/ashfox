//! Presentation cameras and device-independent player input.
mod input;
use super::SpatialReader;
use ashfox_bevy::foundation::regional::spatial::{Layer, Path, Probe, SpatialQuery};
use bevy::{
    math::{DVec2, DVec3 as V},
    prelude::*,
};
pub use input::*;
use std::collections::BTreeSet;

/// Presentation rig.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum GameplayMode {
    /// Posed socket.
    First,
    /// Lateral boom.
    Shoulder,
    /// Cursor-centred zoom.
    Overhead,
}
/// World metres and radians. Supply a fresh frame after movement using EntityPose::view.
#[derive(Clone, Copy)]
pub struct ViewFrame {
    /// Active rig.
    pub mode: GameplayMode,
    /// Presented root plus stable eye offset inside the capsule.
    pub pivot: V,
    /// Stabilised socket in presentation space, or full posed socket for head bob.
    pub eye: Option<V>,
    /// Zero faces -Z, positive turns left.
    pub yaw: f64,
    /// Positive looks up.
    pub pitch: f64,
    /// Desired boom length.
    pub distance: f64,
    /// Signed lateral offset.
    pub shoulder: f64,
    /// Aim weight in [0,1].
    pub aim: f64,
    /// Vertical degrees.
    pub fov: f64,
    /// Aim lens in degrees.
    pub aim_fov: f64,
    /// Current host-selected target, None immediately on removal.
    pub target: Option<V>,
    /// NDC point on the horizontal pivot plane.
    pub cursor: Option<DVec2>,
    /// Teleport or history discontinuity.
    pub cut: bool,
}
/// Configured bounds.
pub struct ViewLimits {
    /// Radians above -π/2.
    pub min_pitch: f64,
    /// Radians below π/2.
    pub max_pitch: f64,
    /// Minimum zoom distance.
    pub min_distance: f64,
    /// Maximum zoom distance.
    pub max_distance: f64,
    /// Metres around the pivot containing the owner's head.
    pub head_radius: f64,
}
/// One resolved perspective pose.
pub struct ViewPose {
    /// World metres.
    pub position: V,
    /// Unit view direction.
    pub forward: V,
    /// Vertical degrees.
    pub fov: f64,
    /// Invalidate temporal history this frame.
    pub camera_cut: bool,
    /// Mask owner and equipment on this view.
    pub hide_owner: bool,
    /// Overhead with something solid above the owner. Fade or cut it away.
    pub occluded: bool,
}
impl ViewPose {
    /// Apply once to an unparented camera in Update, before transform propagation.
    pub fn apply(
        &self,
        transform: &mut Transform,
        lens: &mut PerspectiveProjection,
        mut camera: EntityCommands,
    ) {
        *transform = Transform::from_translation(self.position.as_vec3())
            .looking_to(self.forward.as_vec3(), Vec3::Y);
        lens.fov = self.fov.to_radians() as f32;
        if self.camera_cut {
            use bevy::camera::CameraProjection;
            camera
                .entry::<ashfox_bevy::AshfoxLookCamera>()
                .and_modify(|mut look| look.set_changed());
            // An absent component leaves the extracted view's previous value
            // untouched. Seed the cut with zero camera motion instead.
            let world_from_view = transform.to_matrix();
            let view_from_world = world_from_view.inverse();
            let clip_from_view = lens.get_clip_from_view();
            let view_from_clip = clip_from_view.inverse();
            let clip_from_world = clip_from_view * view_from_world;
            camera.insert(bevy::core_pipeline::prepass::PreviousViewData {
                view_from_world,
                clip_from_view,
                view_from_clip,
                clip_from_world,
                unjittered_clip_from_world: clip_from_world,
                world_from_clip: world_from_view * view_from_clip,
            });
        }
    }
}
/// Persistent presentation state. Attach to one camera.
#[derive(Component)]
pub struct GameplayView {
    limits: ViewLimits,
    query: SpatialQuery,
    /// Additional collider IDs to ignore.
    pub gear: BTreeSet<String>,
    previous: Option<V>,
    mode: Option<GameplayMode>,
    zoom: f64,
    pan: V,
    arm: f64,
    hold: f64,
    side: f64,
    aim: f64,
    kick: f64,
    offset: DVec2,
    recovering: bool,
    occluded: bool,
}
fn forward(yaw: f64, pitch: f64) -> V {
    V::new(
        -yaw.sin() * pitch.cos(),
        pitch.sin(),
        -yaw.cos() * pitch.cos(),
    )
}
impl GameplayView {
    /// Exclude the actor's spatial key.
    pub fn new(owner: String, limits: ViewLimits) -> Self {
        let l = &limits;
        assert!(
            l.min_pitch <= l.max_pitch
                && l.min_pitch > -std::f64::consts::FRAC_PI_2
                && l.max_pitch < std::f64::consts::FRAC_PI_2
                && l.min_distance > 0.
                && l.max_distance >= l.min_distance
                && l.head_radius >= 0.
                && (l.head_radius + l.max_distance).is_finite()
        );
        Self {
            limits,
            query: SpatialQuery {
                origin: [0.; 3],
                path: Path::Overlap,
                probe: Probe::Point,
                exclude: Some(owner),
                layers: Some(vec![
                    Layer::Terrain,
                    Layer::Bridge,
                    Layer::Structure,
                    Layer::Door,
                    Layer::Model,
                ]),
                limit: 16,
            },
            gear: BTreeSet::new(),
            previous: None,
            mode: None,
            zoom: 0.,
            pan: V::ZERO,
            arm: 0.,
            hold: 0.,
            side: 0.,
            aim: 0.,
            kick: 0.,
            offset: DVec2::ZERO,
            recovering: false,
            occluded: false,
        }
    }
    /// Add a bounded pitch impulse.
    pub fn recoil(&mut self, radians: f64) {
        if radians.is_finite() {
            self.kick = (self.kick + radians).clamp(-0.15, 0.15)
        }
    }
    fn sweep(&mut self, reader: &mut SpatialReader<'_>, start: V, delta: V) -> Option<f64> {
        let travel = delta.length();
        self.query.origin = start.into();
        self.query.path = if travel > 0. {
            Path::Cast {
                direction: (delta / travel).into(),
                travel,
            }
        } else {
            Path::Overlap
        };
        let answer = reader
            .world
            .query(&self.query, reader.scratch, reader.allowance);
        if !matches!(answer.status, "hit" | "miss") {
            return None;
        }
        let Some(h) = answer
            .hits
            .iter()
            .find(|h| !self.gear.contains(h.entity.as_ref()))
        else {
            return Some(travel);
        };
        (!h.start_overlap).then(|| (h.distance - 0.002).max(0.))
    }
    fn boom(&mut self, f: ViewFrame, dir: V, scale: f64, aspect: f64, cut: bool) -> V {
        if f.mode == GameplayMode::First {
            return f.eye.unwrap_or(f.pivot) - f.pivot;
        }
        let right = V::new(f.yaw.cos(), 0., -f.yaw.sin());
        let d = f
            .distance
            .clamp(self.limits.min_distance, self.limits.max_distance);
        let arm = -dir * d;
        if f.mode == GameplayMode::Shoulder {
            return arm + right * self.side;
        }
        if cut {
            self.pan = V::ZERO
        } else if let Some(cursor) = f.cursor
            && self.zoom != d
        {
            let ray = dir + right * cursor.x * scale * aspect + right.cross(dir) * cursor.y * scale;
            if ray.y < -1e-5 {
                self.pan += (ray * (dir.y / ray.y) - dir) * (self.zoom - d);
            }
        }
        self.zoom = d;
        arm + self.pan
    }
    fn place(&mut self, w: &mut SpatialReader<'_>, f: ViewFrame, boom: V, dt: f64) -> Option<V> {
        let (pivot, cut) = (f.pivot, f.cut);
        let allowed = self.sweep(w, pivot, boom)?;
        let span = boom.length();
        self.occluded = f.mode == GameplayMode::Overhead && allowed < span;
        // Overhead only its own position has to be clear. A lintel, a roof or a crown
        // on the way down occludes the owner and does not pull the camera to the floor.
        if self.occluded && self.sweep(w, pivot + boom, V::ZERO).is_some() {
            self.arm = span;
            self.hold = 0.;
            self.recovering = false;
            return Some(pivot + boom);
        }
        let mut length = allowed;
        if !cut && self.recovering && allowed > self.arm {
            length = if self.hold > 0. {
                self.arm
            } else {
                self.arm + (allowed - self.arm) * -(-10. * dt).exp_m1()
            };
        }
        let dir = boom.normalize_or_zero();
        let mut position = pivot + dir * length;
        // Sweep the orbit chord too. Try retaining the compressed arm first.
        if !cut && let Some(prev) = self.previous {
            for i in 0..6 {
                let chord = position - prev;
                if self
                    .sweep(w, prev, chord)
                    .is_some_and(|d| d >= chord.length())
                {
                    break;
                }
                length = if i == 5 {
                    0.
                } else if length > self.arm {
                    self.arm
                } else {
                    length / 2.
                };
                position = pivot + dir * length;
            }
        }
        self.hold = if cut { 0. } else { (self.hold - dt).max(0.) };
        if length < span && (cut || length < self.arm) {
            self.hold = 0.08;
        }
        self.recovering = length < span - 0.0001;
        self.arm = length;
        Some(position)
    }
    /// Resolve once per presented frame. Supply near metres and viewport aspect.
    /// Skip presentation if the pivot is blocked or spatial data is unavailable.
    pub fn update(
        &mut self,
        w: &mut SpatialReader<'_>,
        f: ViewFrame,
        dt: f64,
        near: f64,
        aspect: f64,
    ) -> Option<ViewPose> {
        let cut = f.cut || self.mode != Some(f.mode);
        let blend = if cut { 1. } else { -(-16. * dt).exp_m1() };
        self.aim += (f.aim.clamp(0., 1.) - self.aim) * blend;
        self.side += (f.shoulder - self.side) * blend;
        let pitch = f.pitch.clamp(self.limits.min_pitch, self.limits.max_pitch);
        let fov = (f.fov + (f.aim_fov - f.fov) * self.aim).clamp(15., 110.);
        let scale = (fov.to_radians() / 2.).tan();
        let radius = (near * V::new(1., scale, scale * aspect).length() + 0.005).max(0.1);
        self.query.probe = Probe::Capsule {
            axis: [0.; 3],
            radius,
        };
        let boom = self.boom(f, forward(f.yaw, pitch), scale, aspect, cut);
        let Some(position) = self.place(w, ViewFrame { cut, ..f }, boom, dt) else {
            self.mode = None;
            return None;
        };
        if let Some(delta) = f
            .target
            .map(|t| t - position)
            .filter(|d| d.length_squared() > 1e-10)
        {
            let yaw = (-delta.x).atan2(-delta.z) - f.yaw;
            self.offset = DVec2::new(
                yaw.sin().atan2(yaw.cos()),
                delta.normalize().y.asin() - pitch,
            );
        } else {
            self.offset *= if cut { 0. } else { (-14. * dt).exp() };
        }
        let dir = forward(
            f.yaw + self.offset.x,
            (pitch + self.offset.y + self.kick).clamp(self.limits.min_pitch, self.limits.max_pitch),
        );
        self.kick *= (-18. * dt).exp();
        self.mode = Some(f.mode);
        self.previous = Some(position);
        Some(ViewPose {
            position,
            forward: dir,
            fov,
            camera_cut: cut,
            hide_owner: f.mode == GameplayMode::First
                || self.arm <= self.limits.head_radius + radius,
            occluded: self.occluded,
        })
    }
}
