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

/// Validate model-space geometry before any rig or renderer is available.
pub fn validate_hit_zones(zones: &[GameHitZone]) -> Result<()> {
    let positive = |v: f64| v.is_finite() && v > 0.;
    let mut ids = HashSet::new();
    for (index, z) in zones.iter().enumerate() {
        let dimensions = match z.shape {
            HitShape::Box => z.size.is_some_and(|s| s.into_iter().all(positive)),
            HitShape::Sphere => z.radius.is_some(),
            HitShape::Capsule => z.radius.is_some() && z.height.is_some(),
        };
        if !dimensions
            || !z.radius.is_none_or(positive)
            || !z.height.is_none_or(positive)
            || z.id.trim().is_empty()
            || z.bone.trim().is_empty()
            || z.tag.trim().is_empty()
            || !ids.insert(&z.id)
            || !positive(z.multiplier)
            || !z
                .center
                .into_iter()
                .chain(z.local_center)
                .all(f64::is_finite)
        {
            return Err(format!("hitzones[{index}] invalid hit zone '{}'", z.id));
        }
    }
    Ok(())
}

impl Rig {
    pub fn validate_zones(&self, zones: &[GameHitZone]) -> Result<()> {
        validate_hit_zones(zones)?;
        for z in zones {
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
        let z = self.zone;
        if matches!(z.shape, HitShape::Box) {
            let half = z.size.unwrap().map(|v| v as f32 * 0.5 + 1e-5);
            let p = self.inverse.transform_point3(point);
            return p.abs().cmple(Vec3::from_array(half)).all();
        }
        // Subtract the published center before applying the independently rounded inverse basis.
        let delta = point.as_dvec3() - self.transform.w_axis.truncate().as_dvec3();
        let mut p = self.inverse.as_dmat4().transform_vector3(delta);
        // Allow one rounding of an f32 surface point.
        p /= 1. + 0.5 * f64::from(f32::EPSILON);
        let r = z.radius.unwrap();
        if matches!(z.shape, HitShape::Capsule) {
            let half = (z.height.unwrap() * 0.5 - r).max(0.);
            p.y -= p.y.clamp(-half, half);
        }
        p.length() <= r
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
