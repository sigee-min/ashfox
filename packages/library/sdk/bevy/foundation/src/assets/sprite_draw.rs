use super::{Result, SpriteAtlas, SpriteLayout, invalid};
use bevy::{
    asset::RenderAssetUsages,
    math::{IRect, IVec2, Rect, URect, UVec2, Vec2},
    mesh::{Indices, Mesh, PrimitiveTopology},
    prelude::{Sprite, Transform},
    sprite::{BorderRect, SliceScaleMode, SpriteImageMode, TextureSlicer},
};

/// Physical top-left placement relative to the camera's world origin (Y down).
/// Use one world unit per device pixel and distinct layers for overlapping controls.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpriteView {
    /// Top left in device pixels.
    pub origin: IVec2,
    /// Logical canvas dimensions.
    pub size: UVec2,
    /// Whole device pixels per logical pixel.
    pub scale: u32,
    /// Scroll bounds in the same coordinates as origin.
    pub clip: Option<IRect>,
    /// Higher layers paint later.
    pub layer: i16,
}

/// One entity per visible pose. Cache the result until the pose or view changes.
pub enum SpriteDraw {
    /// Spawn this pair directly.
    Sprite(Sprite, Transform),
    /// Use Mesh2d with a shared ColorMaterial from the atlas texture.
    /// The native slicer scales down corners, fits repeats to whole tiles and cannot clip bands.
    Mesh(Mesh, Transform),
}

impl SpriteView {
    fn local_clip(self) -> URect {
        let size = self.size * self.scale;
        self.clip.map_or(
            URect {
                min: UVec2::ZERO,
                max: size,
            },
            |r| {
                let local = |p: IVec2| {
                    p.saturating_sub(self.origin)
                        .max(IVec2::ZERO)
                        .as_uvec2()
                        .min(size)
                };
                URect {
                    min: local(r.min),
                    max: local(r.max),
                }
            },
        )
    }
    /// Test a Bevy physical cursor or touch position using the same viewport as drawing.
    pub fn contains(self, atlas: &SpriteAtlas, id: &str, point: IVec2) -> Result<bool> {
        let l = atlas
            .sprites
            .get(id)
            .ok_or_else(|| invalid("unknown sprite frame"))?
            .layout(self.size, self.scale)?;
        let p = point.saturating_sub(self.origin);
        Ok(p.min_element() >= 0 && l.contains(p.as_uvec2(), self.local_clip()))
    }
    /// Extract one ordered layer for a Camera2d. Blank or fully clipped poses return None.
    pub fn draw(self, atlas: &SpriteAtlas, id: &str) -> Result<Option<SpriteDraw>> {
        let frame = atlas
            .sprites
            .get(id)
            .ok_or_else(|| invalid("unknown sprite frame"))?;
        let l = frame.layout(self.size, self.scale)?;
        let (Some(p), Some(t)) = (&frame.packed, &frame.trim) else {
            return Ok(None);
        };
        let image = atlas
            .texture
            .as_ref()
            .ok_or_else(|| invalid("sprite texture not loaded"))?;
        let clip = self.local_clip();
        let trim = UVec2::new(t.x, t.y) * self.scale;
        let full = if frame.nine_slice.is_some() {
            self.size
        } else {
            UVec2::new(t.w, t.h)
        } * self.scale;
        let min = clip.min.max(trim);
        let max = clip.max.min(trim + full);
        if min.cmpge(max).any() {
            return Ok(None);
        }
        let at = self.origin.as_vec2();
        let transform = |center: Vec2| {
            Transform::from_xyz(at.x + center.x, -at.y - center.y, self.layer as f32)
        };
        let packed = Vec2::new(p.x as f32, p.y as f32);
        let mut mode = SpriteImageMode::Auto;
        let scale = self.scale as f32;
        let rect = if frame.nine_slice.is_some() && self.size != l.source() {
            let [x, y] = l.repeats();
            if self.size.cmplt(l.source()).any() || x || y || min != trim || max != trim + full {
                let mesh = l.mesh(
                    clip,
                    packed,
                    Vec2::new(atlas.width as f32, atlas.height as f32),
                );
                return Ok(Some(SpriteDraw::Mesh(mesh, transform(Vec2::ZERO))));
            }
            let (a, b) = l.borders();
            mode = SpriteImageMode::Sliced(TextureSlicer {
                border: BorderRect {
                    min_inset: a.as_vec2(),
                    max_inset: b.as_vec2(),
                },
                center_scale_mode: SliceScaleMode::Stretch,
                sides_scale_mode: SliceScaleMode::Stretch,
                max_corner_scale: scale,
            });
            Rect {
                min: packed,
                max: packed + l.source().as_vec2(),
            }
        } else {
            Rect {
                min: packed + (min - trim).as_vec2() / scale,
                max: packed + (max - trim).as_vec2() / scale,
            }
        };
        let size = (max - min).as_vec2();
        Ok(Some(SpriteDraw::Sprite(
            Sprite {
                image: image.clone(),
                rect: Some(rect),
                custom_size: Some(size),
                image_mode: mode,
                ..Default::default()
            },
            transform(min.as_vec2() + size * 0.5),
        )))
    }
}

impl SpriteLayout<'_> {
    fn mesh(&self, clip: URect, packed: Vec2, atlas: Vec2) -> Mesh {
        let mut positions = Vec::new();
        let mut uvs = Vec::new();
        let mut indices = Vec::new();
        for (src, dst, tile) in self.patches() {
            let min = dst.min.max(clip.min);
            let max = dst.max.min(clip.max);
            if min.cmpge(max).any() {
                continue;
            }
            let start = dst.min + (min - dst.min) / tile * tile;
            for y in (start.y..max.y).step_by(tile.y as usize) {
                for x in (start.x..max.x).step_by(tile.x as usize) {
                    let at = UVec2::new(x, y);
                    let lo = min.max(at);
                    let hi = max.min(at.saturating_add(tile));
                    let i = positions.len() as u32;
                    for v in [lo, UVec2::new(lo.x, hi.y), hi, UVec2::new(hi.x, lo.y)] {
                        let uv = packed
                            + src.min.as_vec2()
                            + (v - at).as_vec2() / tile.as_vec2() * src.size().as_vec2();
                        positions.push([v.x as f32, -(v.y as f32), 0.]);
                        uvs.push((uv / atlas).to_array());
                    }
                    indices.extend([i, i + 1, i + 2, i, i + 2, i + 3]);
                }
            }
        }
        Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        )
        .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, positions)
        .with_inserted_attribute(Mesh::ATTRIBUTE_UV_0, uvs)
        .with_inserted_indices(Indices::U32(indices))
    }
}

impl SpriteView {
    /// Draw at native logical size. Reserve five successive layers, starting at this view.
    pub fn draw_gauge(
        self,
        atlas: &SpriteAtlas,
        gauge: &super::SpriteGauge,
    ) -> Result<Vec<SpriteDraw>> {
        use super::SpriteState::{Gain, Trail, Value};
        let mut draws = Vec::with_capacity(5);
        let rail = &gauge.rail;
        for (index, (state, id)) in gauge.layers().enumerate() {
            let mut view = self;
            view.layer = self
                .layer
                .checked_add(index as i16)
                .ok_or_else(|| invalid("gauge layer overflow"))?;
            if matches!(state, Trail | Value | Gain) {
                let width = match state {
                    Trail => gauge.trail(),
                    Value => gauge.live(),
                    _ => rail.w,
                };
                let scale = self.scale as i32;
                let min = self.origin + IVec2::new(rail.x as i32, rail.y as i32) * scale;
                let clip = IRect {
                    min,
                    max: min + IVec2::new(width as i32, rail.h as i32) * scale,
                };
                view.clip = Some(self.clip.map_or(clip, |r| r.intersect(clip)));
                if state == Gain {
                    let frame = &atlas.sprites[id];
                    view.origin = min + IVec2::X * gauge.live() as i32 * scale;
                    view.size = UVec2::new(frame.width, frame.height);
                }
            }
            if let Some(draw) = view.draw(atlas, id)? {
                draws.push(draw);
            }
        }
        Ok(draws)
    }
}
