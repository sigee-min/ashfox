//! BAT rows address the rigid GLB skin in export order. Check the pair before
//! handing either file to the renderer. No per-actor decoding or second bake.
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef};
use bevy::{
    asset::RenderAssetUsages,
    color::ColorToComponents,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};
use bevy::{camera::primitives::Aabb, prelude::*};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Clip {
    id: usize,
    clip_id: String,
    start_row: u32,
    frame_count: u32,
    duration_seconds: f64,
    r#loop: String,
}

impl Clip {
    pub fn frame(&self, time: f32) -> f32 {
        let last = (self.frame_count - 1) as f32;
        self.start_row as f32
            + last * (time / (self.duration_seconds as f32).max(0.0001)).clamp(0., 1.)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Meta {
    schema_version: u32,
    pub bone_count: u32,
    texels_per_bone: u32,
    pub width: u32,
    pub height: u32,
    fps: u32,
    format: String,
    pub normal_scale: Option<[f32; 3]>,
    pub clips: HashMap<String, Clip>,
}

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
                let meta: Meta =
                    serde_json::from_slice(&raw).map_err(|e| format!("BAT metadata: {e}"))?;
                let limit = 16384;
                if meta.schema_version != 2
                    || meta.texels_per_bone != 3
                    || meta.format != "rgba16f"
                    || !(1..=120).contains(&meta.fps)
                    || !(1..=limit).contains(&meta.width)
                    || !(1..=limit).contains(&meta.height)
                    || meta.bone_count.checked_mul(3) != Some(meta.width)
                    || meta
                        .normal_scale
                        .is_some_and(|s| s.iter().any(|v| !v.is_finite() || *v <= 0.))
                {
                    return Err(
                        "invalid BAT format, dimensions, normal scale or device limit".into(),
                    );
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

impl Meta {
    pub(super) fn validate(
        &self,
        rig: &ashfox_bevy_animation::evaluation::Rig,
        actions: &Value,
    ) -> Result<(), String> {
        if rig.skin.len() != self.bone_count as usize {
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
        let mut rows = 0;
        let mut count = 0;
        for (id, animation) in clips.into_iter().enumerate() {
            let duration = animation.duration;
            let rigid = animation.tracks.is_empty() && !animation.paint.is_empty();
            let frames = if rigid || duration <= 1e-6 {
                1
            } else {
                ((duration * self.fps as f64 - 1e-6).ceil() as u32).saturating_add(1)
            };
            for key in &animation.actions {
                let clip = self
                    .clips
                    .get(key)
                    .ok_or_else(|| format!("missing BAT action {key}"))?;
                if clip.id != id
                    || animation.name != clip.clip_id
                    || clip.start_row != rows
                    || clip.frame_count != frames
                    || duration < 0.
                    || duration != clip.duration_seconds
                    || animation.extras["ashfoxLoop"] != clip.r#loop
                    || !matches!(clip.r#loop.as_str(), "loop" | "once" | "hold_on_last_frame")
                {
                    return Err(format!("invalid BAT clip or range for {key}"));
                }
                count += 1;
            }
            rows = rows.saturating_add(frames);
        }
        let wanted = actions.as_object().ok_or("missing regional actions")?;
        if count != self.clips.len()
            || rows == 0
            || rows != self.height
            || wanted.is_empty()
            || wanted
                .iter()
                .any(|(key, id)| self.clips.get(key).is_none_or(|c| *id != c.clip_id))
        {
            return Err("BAT actions or rows disagree with GLB".into());
        }
        Ok(())
    }
}

pub(in crate::regional::draw) struct Bat {
    pub(super) meta: Meta,
    pub(super) image: Image,
    pub(super) bounds: Aabb,
    pub(super) actions: Value,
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
