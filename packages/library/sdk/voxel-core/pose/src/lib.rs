//! Renderer-independent actor data. Times are seconds. Transforms are column-major.
#![forbid(unsafe_code)]
pub use glam::{Mat4, Quat, Vec3, Vec4};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
mod reader;
pub use reader::{read_document, read_motion, read_rig};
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
#[derive(Debug, Clone, Serialize)]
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
    times: std::sync::Arc<[f32]>,
    #[cfg_attr(target_arch = "wasm32", serde(skip))]
    values: std::sync::Arc<[Vec4]>,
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
            times: times.into(),
            values: values.into(),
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
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PaintChoice {
    pub mask: u32,
    pub value: u32,
}
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum PaintTarget {
    Required(String),
    Bound(PaintChoice),
}
pub type PaintKeys = std::sync::Arc<[(f32, bool)]>;
#[derive(Debug, Clone, Serialize)]
pub struct Clip {
    pub name: String,
    pub extras: Value,
    pub duration: f64,
    pub looping: bool,
    pub actions: Vec<String>,
    pub tracks: std::sync::Arc<[Track]>,
    pub paint: Vec<(usize, PaintTarget, PaintKeys)>,
}
#[derive(Debug, Clone, Default, Serialize)]
pub struct Rig {
    pub joints: Vec<Joint>,
    pub clips: Vec<Clip>,
    pub skin: Vec<usize>,
    pub bindings: HashMap<String, usize>,
    pub sockets: HashMap<String, usize>,
    pub zones: Vec<GameHitZone>,
    #[serde(skip)]
    patches: HashMap<String, (usize, PaintChoice)>,
    #[serde(skip)]
    aim: Vec<Aim>,
}
impl Rig {
    pub fn has_patches(&self) -> bool {
        !self.patches.is_empty()
    }

    /// Heap bytes of the expanded keys, counted once per channel that reads them.
    pub fn sample_bytes(&self) -> usize {
        self.clips
            .iter()
            .map(|c| {
                let tracks = c.tracks.iter();
                tracks
                    .map(|t| size_of_val(&*t.times) + size_of_val(&*t.values))
                    .sum::<usize>()
                    + c.paint.iter().map(|p| size_of_val(&*p.2)).sum::<usize>()
            })
            .sum()
    }

    /// Validate resolved joint frames and every used channel before publishing any clip.
    pub fn attach(&mut self, set: &Rig) -> Result<()> {
        // The exporter includes only rig joints in the motion skeleton. Component bones
        // can have scene bindings of their own without declaring motion channels.
        if self.skin.is_empty()
            || self.bindings.iter().any(|(id, &index)| {
                self.joints[index].data["motionChannels"].is_array()
                    != set.bindings.contains_key(id)
            })
        {
            return Err("incompatible motion skeleton".into());
        }
        let mut map = vec![None; set.joints.len()];
        for (id, &i) in set.bindings.iter().chain(&set.sockets) {
            let targets = if set.sockets.contains_key(id) {
                &self.sockets
            } else {
                &self.bindings
            };
            let &j = targets.get(id).ok_or("missing motion target")?;
            let a = &self.joints[j];
            let b = &set.joints[i];
            if a.parent.map(|p| &self.joints[p].id) != b.parent.map(|p| &set.joints[p].id)
                || a.rest.translation != b.rest.translation
                || a.rest.rotation != b.rest.rotation
                || a.rest.scale != b.rest.scale
                || a.data["motionChannels"] != b.data["motionChannels"]
            {
                return Err(format!("incompatible motion joint {id}"));
            }
            map[i] = Some(j);
        }
        for id in set.sockets.keys() {
            if self.bindings.contains_key(id) {
                return Err(format!("missing motion anchor {id}"));
            }
        }
        let resolve = |i: usize| map.get(i).copied().flatten().ok_or("unbound motion joint");
        let names: HashSet<_> = self
            .clips
            .iter()
            .flat_map(|c| c.actions.iter().chain([&c.name]))
            .collect();
        let mut clips = Vec::new();
        for c in &set.clips {
            if c.actions
                .iter()
                .chain([&c.name])
                .any(|name| names.contains(name))
            {
                return Err(format!("duplicate motion {}", c.name));
            }
            let mut next = c.clone();
            for track in std::sync::Arc::make_mut(&mut next.tracks) {
                track.joint = resolve(track.joint)?;
                let key = match track.path {
                    Path::Rotation => "rotation",
                    Path::Translation => "position",
                    Path::Scale => "scale",
                };
                if !self.joints[track.joint].data["motionChannels"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == key))
                {
                    return Err(format!("missing motion channel {key}"));
                }
            }
            for (joint, target, _) in &mut next.paint {
                *joint = resolve(*joint)?;
                let PaintTarget::Required(id) = target else {
                    return Err("model-local motion choice".into());
                };
                let (_, choice) = self
                    .patches
                    .get(id)
                    .filter(|(owner, _)| owner == joint)
                    .ok_or_else(|| format!("missing motion expression {id}"))?;
                *target = PaintTarget::Bound(*choice);
            }
            clips.push(next);
        }
        self.clips.extend(clips);
        Ok(())
    }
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
    /// Local translation, quaternion and scale followed by column-major model matrices.
    pub fn write_transforms(&self, row: &mut [f32]) -> Result<()> {
        let n = self.local.len();
        if row.len() != n * 26 || self.world.len() != n {
            return Err("invalid pose row".into());
        }
        for (t, out) in self.local.iter().zip(row.chunks_exact_mut(10)) {
            out[..3].copy_from_slice(&t.translation.to_array());
            out[3..7].copy_from_slice(&t.rotation.to_array());
            out[7..].copy_from_slice(&t.scale.to_array());
        }
        for (m, out) in self.world.iter().zip(row[n * 10..].chunks_exact_mut(16)) {
            out.copy_from_slice(&m.to_cols_array());
        }
        Ok(())
    }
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
    evaluate_layers(rig, &[sample_layer(rig, i, t)?], &Controls::default())
}
fn sample_layer(rig: &Rig, clip: usize, seconds: f64) -> Result<Layer<'static>> {
    Ok(Layer {
        clip,
        seconds,
        weight: 1.,
        looping: rig.clips.get(clip).ok_or("unknown clip")?.looping,
        selected: None,
        additive: false,
        group: 0,
    })
}
pub fn evaluate_layers<'a>(
    rig: &'a Rig,
    layers: &[Layer<'_>],
    controls: &Controls,
) -> Result<Pose<'a>> {
    let mut scratch = PoseScratch::default();
    scratch.evaluate(rig, layers, controls)
}

/// One set of bounded joint and mixing buffers per lane.
#[derive(Default)]
pub struct PoseScratch {
    local: Vec<Local>,
    world: Vec<Mat4>,
    base: Vec<Local>,
    weights: Vec<(Quat, f32)>,
}

/// Explicit clip indices and times, with optional world matrices for anatomical queries.
pub struct Samples<'a> {
    pub clips: &'a [usize],
    pub seconds: &'a [f64],
    pub instances: Option<&'a [Mat4]>,
}
impl Samples<'_> {
    /// Write local TRS, model matrices and optional zone matrices into one caller-owned row.
    pub fn at(&self, rig: &Rig, i: usize, lane: &mut PoseScratch, row: &mut [f32]) -> Result<()> {
        let clip = *self.clips.get(i).ok_or("missing clip")?;
        let seconds = *self.seconds.get(i).ok_or("missing time")?;
        let instance = self
            .instances
            .map(|m| m.get(i).copied().ok_or("missing instance"))
            .transpose()?;
        let n = rig.joints.len();
        let width = n * 26
            + if instance.is_some() {
                rig.zones.len() * 16
            } else {
                0
            };
        if row.len() != width {
            return Err("invalid pose row".into());
        }
        let pose = lane.evaluate(
            rig,
            &[sample_layer(rig, clip, seconds)?],
            &Controls::default(),
        )?;
        pose.write_transforms(&mut row[..n * 26])?;
        let result = if let Some(world) = instance {
            hits::zone_matrices(&pose, world, &mut row[n * 26..])
        } else {
            Ok(())
        };
        lane.local = pose.local;
        lane.world = pose.world;
        result
    }
}
impl PoseScratch {
    fn evaluate<'a>(
        &mut self,
        rig: &'a Rig,
        layers: &[Layer<'_>],
        controls: &Controls,
    ) -> Result<Pose<'a>> {
        self.local.clear();
        self.local.extend(rig.joints.iter().map(|j| j.rest));
        let mut pose = Pose {
            rig,
            local: std::mem::take(&mut self.local),
            world: std::mem::take(&mut self.world),
        };
        let mut group = None;
        let base = &mut self.base;
        base.clear();
        let weights = &mut self.weights;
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
