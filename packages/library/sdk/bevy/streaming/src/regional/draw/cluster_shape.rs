//! Resolve the writer's joint runs once, in the local frame of the moving
//! ancestor. The native animation player then moves the cluster as a child.
use ashfox_bevy_foundation::{assets::game::PackBlock, regional::RegionalBatch};
use bevy::{
    animation::{AnimatedBy, AnimationTargetId},
    camera::primitives::Aabb,
    gltf::gltf,
    prelude::*,
};
use std::collections::HashMap;

pub(super) const CLUSTER: usize = 32 * 4;
type Corner = [[f32; 4]; 4];
#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub(super) struct Surface {
    pub page: Option<usize>,
    pub cutoff: u32,
    pub blend: bool,
    pub emission: u32,
    pub flora: [u32; 4],
    pub two_sided: bool,
}
pub(super) struct Row {
    pub tag: u32,
    pub source: Option<usize>,
    pub driver: Option<usize>,
    pub bounds: Aabb,
    pub surface: Surface,
    pub shadow: bool,
}
struct Bone {
    parent: Option<usize>,
    id: usize,
    target: AnimationTargetId,
    rest: Transform,
}
#[derive(Default)]
pub(super) struct Rig(Vec<Bone>);
impl Rig {
    // Regional drivers animate rotation and translation only. The product of
    // the smallest rest scales bounds contraction under any parent rotation.
    pub(super) fn min_scale(&self, driver: usize) -> f32 {
        let mut scale = 1.;
        let mut next = Some(driver);
        for bone in self.0.iter().rev() {
            if next == Some(bone.id) {
                scale *= bone.rest.scale.abs().min_element();
                next = bone.parent;
            }
        }
        scale
    }

    pub fn spawn(&self, root: Entity, commands: &mut Commands) -> HashMap<usize, Entity> {
        let mut drivers = HashMap::new();
        if !self.0.is_empty() {
            commands.entity(root).insert(AnimationPlayer::default());
        }
        for bone in &self.0 {
            let parent = bone.parent.map_or(root, |p| drivers[&p]);
            let e = commands
                .spawn((
                    ChildOf(parent),
                    bone.rest,
                    Visibility::Inherited,
                    bone.target,
                    AnimatedBy(root),
                ))
                .id();
            drivers.insert(bone.id, e);
        }
        drivers
    }
}
#[derive(Default)]
pub(super) struct Shape {
    pub corners: Vec<Corner>,
    pub rig: Rig,
    pub rows: Vec<Row>,
    pub poses: [Vec<Transform>; 16],
}
#[derive(Default)]
struct Scene {
    matrices: HashMap<usize, Mat4>,
    shadows: HashMap<usize, bool>,
    rig: Rig,
}
impl Scene {
    fn walk(&mut self, node: gltf::Node, parent: Option<usize>, path: &mut Vec<Name>) {
        let id = node.index();
        let local = Mat4::from_cols_array_2d(&node.transform().matrix());
        let world = parent.map_or(local, |p| self.matrices[&p] * local);
        let extra = node
            .extras()
            .as_ref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s.get()).ok());
        let shadow = parent.is_none_or(|p| self.shadows[&p])
            && extra.is_none_or(|e| e["ashfoxCastShadow"] != false);
        self.matrices.insert(id, world);
        self.shadows.insert(id, shadow);
        path.push(Name::new(
            node.name()
                .map_or_else(|| format!("GltfNode{id}"), String::from),
        ));
        self.rig.0.push(Bone {
            id,
            parent,
            target: AnimationTargetId::from_names(path.iter()),
            rest: Transform::from_matrix(local),
        });
        for child in node.children() {
            self.walk(child, Some(id), path);
        }
        path.pop();
    }
}

struct Points {
    factors: Corner,
    values: Vec<Corner>,
    indices: Vec<u32>,
    surface: Surface,
}

fn skinning(node: &gltf::Node, scene: &Scene, bin: &[u8]) -> Vec<Mat4> {
    let Some(skin) = node.skin() else {
        return vec![scene.matrices[&node.index()]];
    };
    let inverse = skin
        .reader(|_| Some(bin))
        .read_inverse_bind_matrices()
        .map(|v| v.collect::<Vec<_>>())
        .unwrap_or_default();
    skin.joints()
        .enumerate()
        .map(|(i, j)| {
            let bind = inverse
                .get(i)
                .map_or(Mat4::IDENTITY, Mat4::from_cols_array_2d);
            scene.matrices[&j.index()] * bind
        })
        .collect()
}

fn points(
    p: gltf::Primitive,
    bin: &[u8],
    matrices: &[Mat4],
    batch: &RegionalBatch,
) -> Option<Points> {
    let material = p.material();
    let map = batch.surfaces.get(material.index()?);
    let scale = map.map_or(Vec2::ONE, |m| Vec2::new(m.width as f32, m.height as f32));
    let pbr = material.pbr_metallic_roughness();
    let tint = Vec4::from_array(pbr.base_color_factor());
    let cutoff = if material.alpha_mode() == gltf::material::AlphaMode::Mask {
        material.alpha_cutoff().unwrap_or(0.5)
    } else {
        0.
    };
    let alpha = match material.alpha_mode() {
        gltf::material::AlphaMode::Mask => AlphaMode::Mask(cutoff),
        gltf::material::AlphaMode::Blend => AlphaMode::Blend,
        gltf::material::AlphaMode::Opaque => AlphaMode::Opaque,
    };
    let (flora, emission) = material
        .extras()
        .as_ref()
        .map(|s| serde_json::from_str::<ashfox_bevy_look::render::MaterialExtras>(s.get()))
        .transpose()
        .ok()?
        .unwrap_or_default()
        .checked(alpha)?
        .cluster();
    let surface = Surface {
        emission: emission.to_bits(),
        flora: flora.to_array().map(f32::to_bits),
        page: map.map(|m| m.page),
        cutoff: cutoff.to_bits(),
        blend: material.alpha_mode() == gltf::material::AlphaMode::Blend,
        two_sided: material.double_sided(),
    };
    let read = p.reader(|_| Some(bin));
    let mut sway = read.read_tex_coords(1).map(|uv| uv.into_f32());
    let mut colors = read.read_colors(0).map(|c| c.into_rgba_f32());
    let mut tangents = read.read_tangents();
    let mut joints = read.read_joints(0).map(|j| j.into_u16());
    let mut values = Vec::new();
    for ((position, normal), uv) in read
        .read_positions()?
        .zip(read.read_normals()?)
        .zip(read.read_tex_coords(0)?.into_f32())
    {
        let joint = joints
            .as_mut()
            .and_then(Iterator::next)
            .map_or(0, |j| j[0] as usize);
        let matrix = matrices.get(joint)?;
        let pos = matrix.transform_point3(position.into());
        let n = matrix
            .inverse()
            .transpose()
            .transform_vector3(normal.into())
            .normalize_or_zero();
        let mut tangent = tangents.as_mut().and_then(Iterator::next).map_or_else(
            || n.any_orthonormal_vector().extend(1.),
            |t| {
                matrix
                    .transform_vector3(Vec3::new(t[0], t[1], t[2]))
                    .normalize_or_zero()
                    .extend(t[3])
            },
        );
        // Tangent handedness only needs the sign. Retain the sway weight without
        // growing the corner buffer or displacing the per-instance UV channel.
        if flora.x > 0. {
            tangent.w *= 1. + sway.as_mut()?.next()?[1];
        }
        let mut color =
            Vec4::from_array(colors.as_mut().and_then(Iterator::next).unwrap_or([1.; 4])) * tint;
        if let Some(m) = map {
            color.w = m.layer as f32 / 255.;
        }
        values.push([
            pos.extend(uv[0] * scale.x).to_array(),
            n.extend(uv[1] * scale.y).to_array(),
            tangent.to_array(),
            color.to_array(),
        ]);
    }
    Some(Points {
        factors: [
            Vec3::from_array(material.emissive_factor())
                .extend(pbr.roughness_factor())
                .to_array(),
            [pbr.metallic_factor(), tint.w, 0., 0.],
            [0.; 4],
            [0.; 4],
        ],
        values,
        indices: read.read_indices()?.into_u32().collect(),
        surface,
    })
}

impl Shape {
    fn append(
        &mut self,
        points: &Points,
        indices: &[u32],
        driver: Option<usize>,
        local: Mat4,
        shadow: bool,
    ) -> Option<()> {
        // Keep each transformed point once per joint, even across cluster boundaries.
        let mut moved = vec![None; points.values.len()];
        // Every draw uses the same two triangles [a,b,c] [a,c,d]. A lone
        // triangle repeats c so its second triangle has no area.
        let triangles = indices.chunks_exact(3);
        if !triangles.remainder().is_empty() {
            return None;
        }
        let mut triangles = triangles.peekable();
        let mut corners = std::iter::from_fn(|| {
            let tri = triangles.next()?;
            let fourth = triangles
                .next_if(|next| next[0] == tri[0] && next[1] == tri[2])
                .map_or(tri[2], |next| next[2]);
            Some([tri[0], tri[1], tri[2], fourth])
        })
        .flatten()
        .peekable();
        while corners.peek().is_some() {
            let mut min = Vec3::splat(f32::INFINITY);
            let mut max = Vec3::splat(f32::NEG_INFINITY);
            let mut refs = [0u32; CLUSTER];
            let mut used = 0;
            for (dst, i) in refs.iter_mut().zip(&mut corners) {
                used += 1;
                let entry = moved.get_mut(i as usize)?;
                let id = if let Some(id) = *entry {
                    id
                } else {
                    let mut c = points.values[i as usize];
                    let at = local.transform_point3(Vec4::from_array(c[0]).truncate());
                    c[0] = at.extend(c[0][3]).to_array();
                    for v in &mut c[1..3] {
                        *v = local
                            .transform_vector3(Vec4::from_array(*v).truncate())
                            .extend(v[3])
                            .to_array();
                    }
                    let id = u32::try_from(self.corners.len()).ok()?;
                    self.corners.push(c);
                    *entry = Some(id);
                    id
                };
                let pos = Vec4::from_array(self.corners[id as usize][0]).truncate();
                min = min.min(pos);
                max = max.max(pos);
                *dst = id;
            }
            let tag = u32::try_from(self.corners.len()).ok()?;
            self.corners.push(points.factors);
            // Store relative references so a shape can be appended at any offset.
            let last = refs[used - 1];
            refs[used..].fill(last);
            for block in refs.chunks_exact(16) {
                self.corners.push(std::array::from_fn(|r| {
                    std::array::from_fn(|c| f32::from_bits(tag - block[r * 4 + c]))
                }));
            }
            self.rows.push(Row {
                tag,
                driver,
                source: None,
                bounds: Aabb::from_min_max(min, max),
                surface: points.surface,
                shadow: shadow && !points.surface.blend,
            });
        }
        Some(())
    }
}

// The published frames are in sixteenths from the cell corner. Vertices
// here are in metres from its centre, already transformed into their bind pose.
pub(super) fn held_parts(block: &PackBlock, values: &[f64]) -> Vec<Transform> {
    let mut parts = vec![Transform::IDENTITY];
    if let Some(states) = &block.states {
        for ((frame, part), &value) in block
            .definition
            .frames
            .iter()
            .zip(&states.parts)
            .zip(values)
        {
            let mut frame = Mat4::from_cols_array(&frame.map(|n| n as f32));
            frame.w_axis -= Vec4::new(8., 0., 8., 0.);
            let bind = Mat4::from_scale(Vec3::splat(1. / 16.)) * frame;
            let (index, slide) = part.motion.axis();
            let axis = [Vec3::X, Vec3::Y, Vec3::Z][index];
            let delta = if slide {
                Mat4::from_translation(axis * (value as f32 / 16.))
            } else {
                Mat4::from_axis_angle(axis, (value as f32).to_radians())
            };
            parts.push(Transform::from_matrix(bind * delta * bind.inverse()));
        }
    }
    parts
}

pub(super) fn decode(
    bytes: &[u8],
    batch: &RegionalBatch,
    block: Option<&PackBlock>,
    cuts: &super::lamps::Exclusions,
) -> Option<Shape> {
    let glb = gltf::Gltf::from_slice_without_validation(bytes).ok()?;
    let bin = glb.blob.as_deref()?;
    let mut scene = Scene::default();
    for node in glb.default_scene().or_else(|| glb.scenes().next())?.nodes() {
        scene.walk(node, None, &mut Vec::new());
    }
    let mut shape = Shape::default();
    if let Some(b) = block
        && let Some(states) = &b.states
    {
        for pose in &states.poses {
            shape.poses[pose.code as usize] = held_parts(b, &pose.values);
        }
    }
    for node in glb
        .nodes()
        .filter(|n| scene.matrices.contains_key(&n.index()))
    {
        let Some(mesh) = node.mesh() else { continue };
        let matrices = skinning(&node, &scene, bin);
        for p in mesh.primitives() {
            let index = p.index();
            let held = points(p, bin, &matrices, batch)?;
            let mut groups = std::collections::BTreeMap::<_, Vec<u32>>::new();
            let mut next = 0;
            let mut append = |first: u32, count: u32, driver: Option<usize>| {
                if first != next {
                    return None;
                }
                next = first.checked_add(count)?;
                let part = (mesh.index(), index);
                for i in (first as usize..next as usize).step_by(3) {
                    groups
                        .entry((driver, cuts.owner(part, i)))
                        .or_default()
                        .extend_from_slice(held.indices.get(i..i + 3)?);
                }
                Some(())
            };
            if let Some(b) = block {
                for &[m, p, first, count, part] in &b.definition.runs {
                    if m as usize == mesh.index() && p as usize == index {
                        append(first, count, (part != 0).then_some(part as usize))?;
                    }
                }
                if next == 0 {
                    continue;
                }
            } else {
                for run in batch
                    .runs
                    .iter()
                    .filter(|r| r.node == node.index() && r.primitive == index)
                {
                    append(run.first, run.count, run.driver)?;
                }
            }
            if next as usize != held.indices.len() {
                return None;
            }
            for ((driver, source), indices) in groups {
                let local = if let Some(d) = driver.filter(|_| block.is_none()) {
                    scene.matrices.get(&d)?.inverse()
                } else {
                    Mat4::IDENTITY
                };
                let start = shape.rows.len();
                shape.append(&held, &indices, driver, local, scene.shadows[&node.index()])?;
                for row in &mut shape.rows[start..] {
                    row.source = source;
                }
            }
        }
    }
    if block.is_none() && shape.rows.iter().any(|r| r.driver.is_some()) {
        shape.rig = scene.rig;
    }
    (!shape.rows.is_empty()).then_some(shape)
}
