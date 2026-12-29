//! BAT rows address the rigid GLB skin in export order. Check the pair before
//! handing either file to the renderer. No per-actor decoding or second bake.
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::assets::game::BatMetadata;
use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef};
use bevy::{
    asset::RenderAssetUsages,
    color::ColorToComponents,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};
use bevy::{camera::primitives::Aabb, prelude::*};
use serde_json::Value;

pub(in crate::regional::draw) struct Files {
    meta: RegionalFileRef,
    texture: RegionalFileRef,
    actions: Value,
}
impl Files {
    pub fn new(design: &RegionalArchetype) -> Result<Self, String> {
        let file = |role: &str| {
            let mut files = design.files.iter().filter(|f| f.role == role);
            let f = files.next().ok_or_else(|| format!("missing {role}"))?;
            if files.next().is_some() {
                return Err(format!("duplicate {role}"));
            }
            Ok(RegionalFileRef {
                parts: None,
                path: f.path.clone(),
                bytes: f.bytes,
                sha256: f.sha256.clone(),
            })
        };
        Ok(Self {
            meta: file("bat.json")?,
            texture: file("bat.bin")?,
            actions: design.behaviour.as_ref().unwrap()["actions"].clone(),
        })
    }

    pub async fn read(self, source: &RegionalSource) -> Result<Bat, String> {
        let raw = source.file(&self.meta).await?;
        let texture = self.texture.clone();
        let (meta, size) = bevy::tasks::AsyncComputeTaskPool::get()
            .spawn(async move {
                let meta = BatMetadata::read(&raw)?;
                let limit = 16384;
                if meta.width > limit
                    || meta.height > limit
                    || meta.normal_scale.is_some_and(|s| s.contains(&0.))
                {
                    return Err("invalid BAT normal scale or device limit".into());
                }
                let size = u64::from(meta.width) * u64::from(meta.height) * 8;
                if size > 64 * 1024 * 1024 || size != self.texture.bytes {
                    return Err("invalid BAT length".into());
                }
                Ok::<_, String>((meta, size))
            })
            .await?;
        let data = source.file(&texture).await?;
        bevy::tasks::AsyncComputeTaskPool::get()
            .spawn(async move {
                if data.len() as u64 != size || data.chunks_exact(2).any(|p| p[1] & 0x7c == 0x7c) {
                    return Err("invalid BAT samples".into());
                }
                let size = Extent3d {
                    width: meta.width,
                    height: meta.height,
                    depth_or_array_layers: 1,
                };
                let image = Image::new(
                    size,
                    TextureDimension::D2,
                    (*data).clone(),
                    TextureFormat::Rgba16Float,
                    RenderAssetUsages::default(),
                );
                let mut bat = Bat {
                    meta,
                    image,
                    actions: self.actions,
                    bounds: Aabb::default(),
                };
                bat.bounds = bat.bounds();
                Ok(bat)
            })
            .await
    }
}

impl Bat {
    pub(super) fn validate(
        &self,
        rig: &ashfox_bevy_animation::evaluation::Rig,
    ) -> Result<(), String> {
        if rig.skin.len() != self.meta.bone_count as usize {
            return Err("BAT skin size mismatch".into());
        }
        let mut previous = "";
        for &joint in &rig.skin {
            let id = rig.joints[joint].id.as_deref().ok_or("unnamed BAT joint")?;
            if previous >= id {
                return Err(format!("invalid BAT joint order at {id}"));
            }
            previous = id;
        }
        let mut clips = rig.clips.iter().collect::<Vec<_>>();
        clips.sort_by_key(|c| &c.name);
        let mut rows = 0u32;
        let mut count = 0;
        for (id, animation) in clips.into_iter().enumerate() {
            let duration = animation.duration;
            let rigid = animation.tracks.is_empty() && !animation.paint.is_empty();
            let frames = if rigid || duration <= 1e-6 {
                1
            } else {
                ((duration * self.meta.fps as f64 - 1e-6).ceil() as u32)
                    .checked_add(1)
                    .ok_or("BAT frame count overflow")?
            };
            for key in &animation.actions {
                let clip = self
                    .meta
                    .clips
                    .get(key)
                    .ok_or_else(|| format!("missing BAT action {key}"))?;
                if clip.id != id
                    || animation.name != clip.clip_id
                    || clip.start_row != u64::from(rows)
                    || clip.frame_count != u64::from(frames)
                    || duration != clip.duration_seconds
                    || animation.extras["ashfoxLoop"] != clip.r#loop
                {
                    return Err(format!("invalid BAT clip or range for {key}"));
                }
                count += 1;
            }
            rows = rows.checked_add(frames).ok_or("BAT row overflow")?;
        }
        let wanted = self.actions.as_object().ok_or("missing regional actions")?;
        if count != self.meta.clips.len()
            || rows == 0
            || rows != self.meta.height
            || wanted.is_empty()
            || wanted
                .iter()
                .any(|(key, id)| self.meta.clips.get(key).is_none_or(|c| *id != c.clip_id))
        {
            return Err("BAT actions or rows disagree with GLB".into());
        }
        Ok(())
    }
}

pub(in crate::regional::draw) struct Bat {
    pub(super) meta: BatMetadata<u32>,
    pub(super) image: Image,
    pub(super) bounds: Aabb,
    actions: Value,
}

pub(super) fn texel(image: &Image, at: u32) -> Vec4 {
    let width = image.width();
    image
        .get_color_at(at % width, at / width)
        .expect("checked RGBA16F extent")
        .to_linear()
        .to_vec4()
}
impl Bat {
    // Quantized model coordinates lie in the unit box. Every affine blend lies
    // inside the union of the endpoint boxes.
    fn bounds(&self) -> Aabb {
        let mut lo = Vec3::splat(f32::INFINITY);
        let mut hi = -lo;
        for at in (0..self.meta.height * self.meta.width).step_by(3) {
            for i in 0..3 {
                let v = texel(&self.image, at + i);
                let radius = v.truncate().abs().element_sum();
                lo[i as usize] = lo[i as usize].min(v.w - radius);
                hi[i as usize] = hi[i as usize].max(v.w + radius);
            }
        }
        Aabb::from_min_max(lo, hi)
    }
}
