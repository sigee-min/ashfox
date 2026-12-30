use super::*;
use glam::Vec2;
#[derive(Default, Debug, Clone, Copy, Deserialize)]
#[serde(default)]
pub(super) struct Limits {
    pitch: Option<[f32; 2]>,
    yaw: Option<[f32; 2]>,
    roll: Option<[f32; 2]>,
}
impl Joint {
    fn rotation_vector(&self, q: Quat) -> Vec3 {
        let local = self.rest.rotation.inverse() * q;
        (if local.w < 0. { -local } else { local }).to_scaled_axis()
    }

    fn accepts(&self, q: Quat) -> bool {
        let angles = self.rotation_vector(q);
        [self.limits.pitch, self.limits.yaw, self.limits.roll]
            .into_iter()
            .zip(angles.to_array())
            .all(|(bound, x)| {
                bound.is_none_or(|[lo, hi]| (lo - 1e-4..=hi + 1e-4).contains(&x.to_degrees()))
            })
    }
}

fn pole(dir: Vec3, preferred: Vec3, fallback: Vec3) -> Vec3 {
    for p in [preferred, fallback, Vec3::NEG_Z, Vec3::X] {
        let perp = p - dir * p.dot(dir);
        if perp.length_squared() > 1e-8 {
            return perp.normalize();
        }
    }
    Vec3::ZERO
}

fn solve(
    [u, l, h]: [&Joint; 3],
    [upper, lower, hand]: [Local; 3],
    target: Vec3,
    offset: Vec3,
) -> Option<[Quat; 2]> {
    if [upper, lower, hand].iter().any(|t| t.scale != Vec3::ONE)
        || !lower.translation.abs_diff_eq(l.rest.translation, 1e-5)
        || !hand.translation.abs_diff_eq(h.rest.translation, 1e-5)
    {
        return None;
    }
    let a = u.rest.rotation * l.rest.translation;
    let b = u.rest.rotation * l.rest.rotation * h.rest.translation;
    let bind = pole((a + b).normalize_or_zero(), a, u.rest.rotation * Vec3::Z);
    let q = upper.rotation * lower.rotation;
    let first = upper.rotation * lower.translation;
    let second = q * (hand.translation + hand.rotation * offset);
    let (x, y) = (first.length(), second.length());
    if x.min(y) < 1e-6 || !target.is_finite() {
        return None;
    }
    let delta = target - upper.translation;
    let dir = delta.try_normalize().unwrap_or(first / x);
    let d = delta.length().clamp((x - y).abs(), x + y).max(1e-7);
    let along = ((x * x + d * d - y * y) / (2. * d)).clamp(-x, x);
    let elbow = dir * along + pole(dir, bind, Vec3::NEG_Z) * (x * x - along * along).max(0.).sqrt();
    let uq =
        (Quat::from_rotation_arc(first / x, elbow.try_normalize()?) * upper.rotation).normalize();
    let lq = (uq.inverse()
        * Quat::from_rotation_arc(second / y, (dir * d - elbow).try_normalize()?)
        * q)
        .normalize();
    (u.accepts(uq) && l.accepts(lq)).then_some([uq, lq])
}

#[derive(Debug, Clone)]
pub(super) struct Aim {
    joint: usize,
    weight: f32,
    look: f32,
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Controls {
    pub aim: Vec2,
    pub look: Vec2,
    pub reactions: Vec<(usize, Local, Local, f32)>,
    /// Main socket and support point expressed in its local frame.
    pub grips: Vec<(usize, Vec3)>,
}
impl Rig {
    pub(super) fn bind_controls(&mut self) -> Result<()> {
        let mut total = 0.;
        let mut look = 0.;
        for (joint, b) in self.joints.iter().enumerate() {
            let weight = |key: &str| -> Result<f32> {
                let Some(w) = b.data.get(key) else {
                    return Ok(0.);
                };
                if ![b.limits.pitch, b.limits.yaw].iter().all(|r| {
                    r.is_some_and(|[lo, hi]| {
                        (-180. ..=0.).contains(&lo) && (0. ..=180.).contains(&hi)
                    })
                }) {
                    return Err("invalid aim limits".into());
                }
                w.as_f64()
                    .filter(|&v| v > 0. && v <= 1.)
                    .map(|w| w as f32)
                    .ok_or_else(|| "invalid aim weight".into())
            };
            let a = Aim {
                joint,
                weight: weight("aimWeight")?,
                look: weight("lookWeight")?,
            };
            if a.weight + a.look > 0. {
                total += a.weight;
                look += a.look;
                self.aim.push(a)
            }
        }
        for a in &mut self.aim {
            if a.weight > 0. {
                a.weight /= total
            }
            if a.look > 0. {
                a.look /= look
            }
        }
        Ok(())
    }
}
impl Controls {
    pub(super) fn apply(&self, rig: &Rig, pose: &mut Pose) -> Result<()> {
        if !self.aim.is_finite() || !self.look.is_finite() {
            return Err("invalid aim".into());
        }
        if self.aim != Vec2::ZERO || self.look != Vec2::ZERO {
            for a in &rig.aim {
                let b = &rig.joints[a.joint];
                let local = &mut pose.local[a.joint];
                let v = b.rotation_vector(local.rotation);
                let aim = self.aim * a.weight;
                let look = self.look * a.look;
                let axis = |x: f32, a: f32, l: f32, [lo, hi]: [f32; 2]| {
                    ((x.to_degrees() + a).clamp(lo, hi) + l)
                        .clamp(lo, hi)
                        .to_radians()
                };
                let xy = Vec2::new(
                    axis(v.x, aim.y, look.y, b.limits.pitch.unwrap()),
                    axis(v.y, aim.x, look.x, b.limits.yaw.unwrap()),
                );
                let radius = ((std::f32::consts::PI - 1e-6).powi(2) - v.z * v.z)
                    .max(0.)
                    .sqrt();
                local.rotation = b.rest.rotation
                    * Quat::from_scaled_axis(xy.clamp_length_max(radius).extend(v.z));
            }
        }
        for &(i, reference, sample, w) in &self.reactions {
            let shift = sample.translation - reference.translation;
            let q = reference.rotation.inverse() * sample.rotation;
            if !(0. ..=1.).contains(&w)
                || !reference.valid()
                || !sample.valid()
                || !shift.is_finite()
            {
                return Err("invalid reaction".into());
            }
            let t = pose.local.get_mut(i).ok_or("unknown reaction joint")?;
            t.translation += shift * w;
            t.rotation = (t.rotation * Quat::IDENTITY.slerp(q, w)).normalize();
        }
        for &(main, target) in &self.grips {
            pose.compose(rig)?;
            let props = &rig.joints.get(main).ok_or("missing grip")?.data["hook"]["props"];
            let free = *rig
                .sockets
                .get(props["assist"].as_str().ok_or("missing assist")?)
                .ok_or("missing free grip")?;
            let p = &rig.joints[free].data["hook"]["props"];
            let bone = |key: &str| {
                rig.bindings
                    .get(p[key].as_str().unwrap_or_default())
                    .copied()
                    .ok_or("invalid arm")
            };
            let (u, l, h) = (bone("root")?, bone("bend")?, bone("end")?);
            let inv = rig.joints[u]
                .parent
                .map_or(Mat4::IDENTITY, |i| pose.world[i].inverse());
            let aim = (inv * pose.world[main]).transform_point3(target);
            let offset = (pose.world[h].inverse() * pose.world[free]).transform_point3(Vec3::ZERO);
            if let Some([upper, lower]) = solve(
                [u, l, h].map(|i| &rig.joints[i]),
                [u, l, h].map(|i| pose.local[i]),
                aim,
                offset,
            ) {
                pose.local[u].rotation = upper;
                pose.local[l].rotation = lower;
            }
        }
        Ok(())
    }
}
