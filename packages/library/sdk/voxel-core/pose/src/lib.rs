//! Renderer-independent actor data. Times are seconds. Transforms are column-major.
#![forbid(unsafe_code)]
pub use glam::{Mat4, Quat, Vec3, Vec4};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
mod reader;
pub use reader::{read_document, read_rig};
mod controls;
mod hits;
pub use controls::*;
pub use hits::*;

pub type Result<T> = std::result::Result<T, String>;
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct Local {
    pub translation: Vec3,
    pub rotation: Quat,
    pub scale: Vec3,
}
impl Default for Local {
    fn default() -> Self {
        Self {
            translation: Vec3::ZERO,
            rotation: Quat::IDENTITY,
            scale: Vec3::ONE,
        }
    }
}
impl Local {
    pub fn matrix(self) -> Mat4 {
        Mat4::from_scale_rotation_translation(self.scale, self.rotation, self.translation)
    }
    fn valid(self) -> bool {
        self.translation.is_finite()
            && self.rotation.is_finite()
            && (self.rotation.length_squared() - 1.).abs() < 0.001
            && self.scale.is_finite()
            && self.scale.abs().min_element() > 0.
    }
}
#[derive(Debug, Serialize)]
pub struct Joint {
    pub node: usize,
    pub parent: Option<usize>,
    pub id: Option<String>,
    pub socket: Option<String>,
    pub rest: Local,
    pub data: Value,
    #[serde(skip)]
    limits: Limits,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Path {
    Translation,
    Rotation,
    Scale,
}
#[derive(Debug, Clone, Serialize)]
pub struct Track {
    pub joint: usize,
    pub path: Path,
    #[cfg_attr(target_arch = "wasm32", serde(skip))]
    times: Vec<f32>,
    #[cfg_attr(target_arch = "wasm32", serde(skip))]
    values: Vec<Vec4>,
    pub step: bool,
}
impl Track {
    pub fn linear(
        joint: usize,
        path: Path,
        keys: impl IntoIterator<Item = (f32, Vec4)>,
    ) -> Result<Self> {
        let (times, values): (Vec<_>, Vec<_>) = keys.into_iter().unzip();
        if times.is_empty()
            || times.iter().any(|t| !t.is_finite() || *t < 0.)
            || times.windows(2).any(|w| w[0] >= w[1])
            || values
                .iter()
                .any(|v| !v.is_finite() || path == Path::Rotation && !v.is_normalized())
        {
            return Err("invalid track".into());
        }
        Ok(Self {
            joint,
            path,
            times,
            values,
            step: false,
        })
    }
    fn sample(&self, time: f32) -> Vec4 {
        let end = self.times.partition_point(|&t| t <= time);
        let i = end.saturating_sub(1);
        let a = self.values[i];
        if self.step || end == 0 || end == self.times.len() {
            return a;
        }
        let f = (time - self.times[i]) / (self.times[end] - self.times[i]);
        let b = self.values[end];
        if self.path == Path::Rotation {
            Vec4::from(Quat::from_vec4(a).slerp(Quat::from_vec4(b), f))
        } else {
            a.lerp(b, f)
        }
    }
}
#[derive(Debug, Serialize)]
pub struct Clip {
    pub name: String,
    pub extras: Value,
    pub duration: f64,
    pub looping: bool,
    pub actions: Vec<String>,
    pub tracks: std::sync::Arc<[Track]>,
    pub paint: Vec<(usize, Value, Vec<(f32, bool)>)>,
}
#[derive(Debug, Default, Serialize)]
pub struct Rig {
    pub joints: Vec<Joint>,
    pub clips: Vec<Clip>,
    pub skin: Vec<usize>,
    pub bindings: HashMap<String, usize>,
    pub sockets: HashMap<String, usize>,
    pub zones: Vec<GameHitZone>,
    #[serde(skip)]
    aim: Vec<Aim>,
}
#[derive(Debug, Clone, Copy)]
pub struct Layer<'a> {
    pub clip: usize,
    pub seconds: f64,
    pub looping: bool,
    pub weight: f32,
    pub selected: Option<&'a [usize]>,
    pub additive: bool,
    pub group: usize,
}
#[derive(Debug, Clone, Serialize)]
pub struct Pose<'a> {
    #[serde(skip)]
    rig: &'a Rig,
    pub local: Vec<Local>,
    pub world: Vec<Mat4>,
}
impl Pose<'_> {
    pub fn socket(&self, name: &str) -> Option<Mat4> {
        let rig = self.rig;
        self.world.get(*rig.sockets.get(name)?).copied()
    }
    fn compose(&mut self, rig: &Rig) -> Result<()> {
        self.world.clear();
        for (joint, local) in rig.joints.iter().zip(&self.local) {
            if !local.valid() {
                return Err("invalid posed transform".into());
            }
            let m = local.matrix();
            let world = if let Some(i) = joint.parent {
                *self.world.get(i).ok_or("invalid parent order")? * m
            } else {
                m
            };
            if !world.is_finite() {
                return Err("nonfinite pose".into());
            }
            self.world.push(world);
        }
        Ok(())
    }
}
/// Exact loop endpoints begin the next cycle. Non-looping clips hold their final sample.
pub fn local_time(seconds: f64, duration: f64, looping: bool) -> Result<(u64, f64)> {
    if !seconds.is_finite() || seconds < 0. || !duration.is_finite() || duration < 0. {
        return Err("invalid clip time".into());
    }
    if duration == 0. {
        return Ok((0, 0.));
    }
    let phase = seconds / duration;
    let nearest = phase.round();
    let seconds = if nearest > 0. && (nearest - phase).abs() <= f64::from(f32::EPSILON) {
        nearest * duration
    } else {
        seconds
    };
    if !looping {
        return Ok((0, seconds.min(duration)));
    }
    let cycles = (seconds / duration + 1e-12).floor();
    if cycles > 9007199254740991. {
        return Err("invalid loop count".into());
    }
    Ok((cycles as u64, (seconds - cycles * duration).max(0.)))
}
pub fn evaluate_pose<'a>(rig: &'a Rig, clip: &str, t: f64) -> Result<Pose<'a>> {
    let i = rig.clip_index(clip).ok_or("unknown clip")?;
    evaluate_layers(
        rig,
        &[Layer {
            clip: i,
            seconds: t,
            weight: 1.,
            looping: rig.clips[i].looping,
            selected: None,
            additive: false,
            group: 0,
        }],
        &Controls::default(),
    )
}
pub fn evaluate_layers<'a>(
    rig: &'a Rig,
    layers: &[Layer<'_>],
    controls: &Controls,
) -> Result<Pose<'a>> {
    let mut pose = Pose {
        rig,
        local: rig.joints.iter().map(|j| j.rest).collect(),
        world: Vec::with_capacity(rig.joints.len()),
    };
    let mut group = None;
    let mut base = Vec::new();
    let mut weights: Vec<(Quat, f32)> = Vec::new();
    for l in layers {
        if layers.len() > 1 && group != Some(l.group) {
            group = Some(l.group);
            base.clone_from(&pose.local);
            weights.clear();
            weights.resize(rig.joints.len(), (Quat::IDENTITY, 0.));
        }

        if l.weight == 0. {
            continue;
        }
        let clip = rig.clips.get(l.clip).ok_or("unknown layer clip")?;
        let t = local_time(l.seconds, clip.duration, l.looping)?.1 as f32;
        if !(0. ..=1.).contains(&l.weight)
            || l.selected
                .is_some_and(|s| s.iter().any(|&i| i >= rig.joints.len()))
        {
            return Err("invalid layer".into());
        }
        for track in clip.tracks.iter() {
            let i = track.joint;
            if i >= pose.local.len() {
                return Err("invalid joint".into());
            }
            if l.selected.is_some_and(|s| !s.contains(&i)) {
                continue;
            }
            let v = track.sample(t);
            let p = &mut pose.local[i];
            let r = if l.additive {
                rig.joints[i].rest
            } else if layers.len() > 1 {
                base[i]
            } else {
                *p
            };
            match track.path {
                Path::Translation => p.translation += (v.truncate() - r.translation) * l.weight,
                Path::Scale => p.scale += (v.truncate() - r.scale) * l.weight,
                Path::Rotation => {
                    let q = Quat::from_vec4(v);
                    let (sample, weight) = if layers.len() > 1 {
                        let (prior, total) = &mut weights[i];
                        *total += l.weight;
                        *prior = if *total == l.weight {
                            q
                        } else {
                            prior.slerp(q, l.weight / *total)
                        };
                        (*prior, total.min(1.))
                    } else {
                        (q, l.weight)
                    };
                    let origin = base.get(i).copied().unwrap_or(*p).rotation;
                    let target = if l.additive {
                        origin * r.rotation.inverse() * sample
                    } else {
                        sample
                    };
                    p.rotation = if weight == 1. {
                        target
                    } else {
                        origin.slerp(target, weight).normalize()
                    };
                }
            }
        }
    }
    controls.apply(rig, &mut pose)?;
    pose.compose(rig)?;
    Ok(pose)
}

impl Rig {
    /// Programmatic channels use the same joint indices and rest channels as imported data.
    pub fn from_joints(ids: impl IntoIterator<Item = String>) -> Result<Self> {
        let mut rig = Self::default();
        for id in ids {
            let node = rig.joints.len();
            if id.is_empty() || rig.bindings.insert(id.clone(), node).is_some() {
                return Err("invalid joint".into());
            }
            rig.joints.push(Joint {
                node,
                id: Some(id),
                parent: None,
                socket: None,
                data: Value::Null,
                rest: Local::default(),
                limits: Default::default(),
            });
        }
        Ok(rig)
    }
    pub fn clip_index(&self, name: &str) -> Option<usize> {
        self.clips
            .iter()
            .position(|c| c.name == name || c.actions.iter().any(|k| k == name))
    }
}

impl<'a> Pose<'a> {
    pub fn from_world(rig: &'a Rig, world: Vec<Mat4>) -> Result<Self> {
        if world.len() != rig.joints.len() {
            return Err("pose length".into());
        }
        Ok(Self {
            rig,
            world,
            local: vec![],
        })
    }
}
