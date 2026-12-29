use super::*;
/// Shape of a damage region, independent of solid material.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HitShape {
    /// Rectangular damage region.
    Box,
    /// Capsule damage region.
    Capsule,
    /// Spherical damage region.
    Sphere,
}

/// Damage target.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameHitZone {
    /// Stable zone ID.
    pub id: String,
    /// Owning bone.
    pub bone: String,
    /// Damage geometry.
    pub shape: HitShape,
    /// Damage multiplier.
    pub multiplier: f64,
    /// Category.
    pub tag: String,
    /// Model centre.
    pub center: [f64; 3],
    /// Bone-local centre.
    pub local_center: [f64; 3],
    /// Box size.
    pub size: Option<[f64; 3]>,
    /// Box lower corner.
    pub min: Option<[f64; 3]>,
    /// Box upper corner.
    pub max: Option<[f64; 3]>,
    /// Capsule or sphere radius.
    pub radius: Option<f64>,
    /// Capsule height.
    pub height: Option<f64>,
}

impl Rig {
    pub fn validate_zones(&self, zones: &[GameHitZone]) -> Result<()> {
        let mut ids = HashSet::new();
        for z in zones {
            let valid = match z.shape {
                HitShape::Box => z
                    .size
                    .is_some_and(|s| s.into_iter().all(|x| x.is_finite() && x > 0.)),
                HitShape::Sphere => z.radius.is_some_and(|r| r.is_finite() && r > 0.),
                HitShape::Capsule => z
                    .radius
                    .zip(z.height)
                    .is_some_and(|(r, h)| r.is_finite() && r > 0. && h.is_finite() && h > 0.),
            };
            if !valid
                || z.id.trim().is_empty()
                || z.tag.trim().is_empty()
                || !z.center.iter().all(|v| v.is_finite())
                || !ids.insert(&z.id)
                || !z.multiplier.is_finite()
                || z.multiplier <= 0.
                || !z.local_center.iter().all(|x| x.is_finite())
            {
                return Err("invalid hit zone".into());
            }
            self.bindings.get(&z.bone).ok_or("unbound zone")?;
        }

        Ok(())
    }
}
#[derive(Debug, Serialize)]
pub struct WorldZone<'a> {
    pub zone: &'a GameHitZone,
    pub transform: Mat4,
    #[serde(skip)]
    inverse: Mat4,
}
pub fn hitzones_at<'a>(pose: &Pose<'a>, world: Mat4) -> Result<Vec<WorldZone<'a>>> {
    shapes(pose, world, &pose.rig.zones)
}
pub fn hitzones_for<'a>(
    pose: &Pose<'_>,
    world: Mat4,
    zones: &'a [GameHitZone],
) -> Result<Vec<WorldZone<'a>>> {
    pose.rig.validate_zones(zones)?;
    shapes(pose, world, zones)
}
fn shapes<'a>(
    pose: &Pose<'_>,
    world: Mat4,
    zones: &'a [GameHitZone],
) -> Result<Vec<WorldZone<'a>>> {
    visit_shapes(pose, world, zones)?.collect()
}
pub(super) fn zone_matrices(pose: &Pose<'_>, world: Mat4, output: &mut [f32]) -> Result<()> {
    for (shape, row) in visit_shapes(pose, world, &pose.rig.zones)?.zip(output.chunks_exact_mut(16))
    {
        row.copy_from_slice(&shape?.transform.to_cols_array());
    }
    Ok(())
}
fn visit_shapes<'a>(
    pose: &Pose<'_>,
    world: Mat4,
    zones: &'a [GameHitZone],
) -> Result<impl Iterator<Item = Result<WorldZone<'a>>>> {
    if !world.is_finite() || world.row(3) != Vec4::W || world.determinant() == 0. {
        return Err("invalid instance transform".into());
    }
    Ok(zones.iter().map(move |zone| {
        let j = *pose.rig.bindings.get(&zone.bone).ok_or("unbound zone")?;
        let transform = world
            * *pose.world.get(j).ok_or("missing joint")?
            * Mat4::from_translation(Vec3::from_array(zone.local_center.map(|x| x as f32)));
        if transform.determinant() == 0. {
            return Err("singular shape".into());
        }
        let inverse = transform.inverse();
        if !inverse.is_finite() {
            return Err("invalid shape".into());
        }
        Ok(WorldZone {
            zone,
            transform,
            inverse,
        })
    }))
}
impl WorldZone<'_> {
    pub fn contains(&self, point: Vec3) -> bool {
        let mut p = self.inverse.transform_point3(point);
        let z = self.zone;
        if let Some(r) = z.radius.filter(|_| !matches!(z.shape, HitShape::Box)) {
            if matches!(z.shape, HitShape::Capsule) {
                let half = (z.height.unwrap() * 0.5 - r).max(0.) as f32;
                p.y -= p.y.clamp(-half, half);
            }
            return p.length_squared() <= (r * r) as f32 + 1e-5;
        }
        p.abs()
            .cmple(Vec3::from_array(
                z.size.unwrap().map(|v| v as f32 * 0.5 + 1e-5),
            ))
            .all()
    }
}
pub fn match_zone(
    zones: &[WorldZone<'_>],
    id: Option<&str>,
    bone: Option<&str>,
    point: Option<Vec3>,
) -> Option<usize> {
    if let Some(i) = id.and_then(|id| zones.iter().position(|z| z.zone.id == id)) {
        return Some(i);
    }
    if let Some(bone) = bone {
        let mut hits = zones
            .iter()
            .enumerate()
            .filter(|(_, z)| z.zone.bone == bone);
        if let Some((i, _)) = hits.next()
            && hits.next().is_none()
        {
            return Some(i);
        }
    }
    let point = point?;
    let mut best = None;
    let mut priority = 0.;
    for (i, z) in zones.iter().enumerate() {
        if z.zone.multiplier > priority && z.contains(point) {
            priority = z.zone.multiplier;
            best = Some(i)
        }
    }
    best
}
