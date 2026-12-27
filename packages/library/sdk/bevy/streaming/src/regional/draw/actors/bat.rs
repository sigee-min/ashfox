//! BAT rows address the rigid GLB skin in export order. Check the pair before
//! handing either file to the renderer. No per-actor decoding or second bake.
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef};
use bevy::{
    asset::RenderAssetUsages,
    color::ColorToComponents,
    render::render_resource::{Extent3d, TextureDimension, TextureFormat},
};
use bevy::{camera::primitives::Aabb, gltf::gltf, prelude::*};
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

    pub async fn read(
        self,
        source: &RegionalSource,
        glb: std::sync::Arc<(Vec<u8>, Option<super::super::playback::Timing>)>,
    ) -> Result<Bat, String> {
        let raw = source.file(&self.meta).await?;
        let texture = self.texture.clone();
        let (meta, size, rows) = bevy::tasks::AsyncComputeTaskPool::get()
            .spawn(async move {
                let bytes = &glb.0;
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
                let glb = gltf::binary::Glb::from_slice(bytes).map_err(|e| e.to_string())?;
                let doc: Value = serde_json::from_slice(&glb.json).map_err(|e| e.to_string())?;
                let rows = meta.validate(&doc, &self.actions)?;
                Ok::<_, String>((meta, size, rows))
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
                    rows,
                    bounds: Aabb::default(),
                };
                bat.panels()?;
                bat.bounds = bat.bounds();
                Ok(bat)
            })
            .await
    }
}

impl Meta {
    fn validate(&self, doc: &Value, actions: &Value) -> Result<u32, String> {
        let skins = doc["skins"].as_array().ok_or("missing BAT skin")?;
        let joints = skins
            .first()
            .and_then(|s| s["joints"].as_array())
            .ok_or("missing BAT joints")?;
        if skins.len() != 1 || joints.len() != self.bone_count as usize {
            return Err("BAT skin size mismatch".into());
        }
        let mut previous = "";
        for index in joints {
            let i = index.as_u64().ok_or("invalid BAT joint index")? as usize;
            let id = doc["nodes"][i]["extras"]["ashfoxId"]
                .as_str()
                .ok_or("unnamed BAT joint")?;
            if previous >= id {
                return Err(format!("invalid BAT joint order at {id}"));
            }
            previous = id;
        }
        let mut clips = doc["animations"]
            .as_array()
            .ok_or("missing BAT animations")?
            .iter()
            .collect::<Vec<_>>();
        clips.sort_by_key(|c| c["name"].as_str());
        let mut rows = 0;
        let mut count = 0;
        for (id, animation) in clips.into_iter().enumerate() {
            let extra = &animation["extras"];
            let duration = extra["ashfoxDurationSeconds"]
                .as_f64()
                .ok_or("missing BAT duration")?;
            let frames = if duration <= 1e-6 {
                1
            } else {
                ((duration * self.fps as f64 - 1e-6).ceil() as u32).saturating_add(1)
            };
            for action in extra["ashfoxActions"]
                .as_array()
                .ok_or("missing BAT actions")?
            {
                let key = action.as_str().ok_or("invalid BAT action")?;
                let clip = self
                    .clips
                    .get(key)
                    .ok_or_else(|| format!("missing BAT action {key}"))?;
                if clip.id != id
                    || animation["name"] != clip.clip_id
                    || clip.start_row != rows
                    || clip.frame_count != frames
                    || duration < 0.
                    || duration != clip.duration_seconds
                    || extra["ashfoxLoop"] != clip.r#loop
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
            || rows > self.height
            || wanted.is_empty()
            || wanted
                .iter()
                .any(|(key, id)| self.clips.get(key).is_none_or(|c| *id != c.clip_id))
        {
            return Err("BAT actions or rows disagree with GLB".into());
        }
        Ok(rows)
    }
}

pub(in crate::regional::draw) struct Bat {
    pub(super) meta: Meta,
    pub(super) image: Image,
    pub(super) bounds: Aabb,
    rows: u32,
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
    fn panels(&self) -> Result<(), String> {
        if self.rows == self.meta.height {
            return Ok(());
        }
        let width = self.meta.width;
        let last = (self.meta.height - 1) * width;
        let first = self.rows * width;
        let digit = |v: f32| (v * 256.).fract() == 0. && (0.0..1.0).contains(&v);
        let mut groups = HashMap::<u32, Vec<u32>>::new();
        for joint in 0..self.meta.bone_count {
            let p = texel(&self.image, last + joint * 3);
            if p == Vec4::ZERO {
                continue;
            }
            if p.z != -2. || !digit(p.x) || !digit(p.y) || !digit(p.w) {
                return Err("invalid BAT panel pointer".into());
            }
            let base = (p.x * 256. + p.y * 65536. + p.w * 16777216.) as u32;
            if base < first || base + self.rows > last || !(base - first).is_multiple_of(self.rows)
            {
                return Err("BAT panel out of bounds".into());
            }
            groups.entry(base).or_default().push(joint);
        }
        let end = first + self.rows * groups.len() as u32;
        if groups.is_empty() || end.div_ceil(width) + 1 != self.meta.height {
            return Err("invalid BAT panel layout".into());
        }
        for (base, joints) in groups {
            if base >= end || joints.len() < 2 {
                return Err("invalid BAT panel group".into());
            }
            for row in 0..self.rows {
                let link = texel(&self.image, base + row);
                if link == Vec4::ZERO {
                    continue;
                }
                let joint = (link.x * 256. + link.y * 65536.) as u32;
                if link.z != 1. || !digit(link.x) || !digit(link.y) || !joints.contains(&joint) {
                    return Err("invalid BAT expression link".into());
                }
            }
        }
        Ok(())
    }
    // Quantized model coordinates lie in the unit box. Every affine blend lies
    // inside the union of the endpoint boxes, including panel substitutions.
    fn bounds(&self) -> Aabb {
        let mut lo = Vec3::splat(f32::INFINITY);
        let mut hi = -lo;
        for at in (0..self.rows * self.meta.width).step_by(3) {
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
