use super::{HitboxKind, NineSlice, Point, Rect, Result, SpriteFrame, invalid, present};
use bevy::math::{DVec2, URect, UVec2};
use serde::Deserialize;

#[derive(Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Minimum {
    width: u32,
    height: u32,
}
#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Stretch,
    Repeat,
}

/// Authored inset and tiling rules. Resolve through [SpriteFrame::layout].
#[derive(Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Layout {
    minimum: Minimum,
    content: Rect,
    #[serde(default, deserialize_with = "present")]
    horizontal: Option<Mode>,
    #[serde(default, deserialize_with = "present")]
    vertical: Option<Mode>,
}

/// Scaled geometry in physical pixels relative to the top left.
pub struct SpriteLayout<'a> {
    pub(super) frame: &'a SpriteFrame,
    pub(super) size: UVec2,
    pub(super) scale: u32,
    /// Resolved inner bounds.
    pub content: URect,
    /// Resolved origin.
    pub pivot: DVec2,
}

impl SpriteFrame {
    pub(super) fn valid_layout(&self) -> bool {
        let Some(l) = &self.layout else { return true };
        let Some(g) = &self.nine_slice else {
            return false;
        };
        let (w, h) = (l.minimum.width, l.minimum.height);
        w > g.left + g.right
            && h > g.top + g.bottom
            && l.content.fits(self.width, self.height, 0)
            && std::iter::once(&l.content)
                .chain(self.hitboxes.iter().map(|b| &b.rect))
                .all(|r| w > self.width - r.w && h > self.height - r.h)
    }
    /// Logical target size and whole device pixels per logical pixel.
    /// Unsliced artwork retains its canvas size.
    pub fn layout(&self, size: UVec2, scale: u32) -> Result<SpriteLayout<'_>> {
        let min = self
            .layout
            .as_ref()
            .map(|l| UVec2::new(l.minimum.width, l.minimum.height));
        if scale == 0
            || size.max_element() > u32::MAX / scale
            || min.is_some_and(|m| size.cmplt(m).any())
            || self
                .nine_slice
                .as_ref()
                .map_or(size != UVec2::new(self.width, self.height), |s| {
                    size.x <= s.left + s.right || size.y <= s.top + s.bottom
                })
            || self
                .hitboxes
                .iter()
                .any(|b| size.x <= self.width - b.rect.w || size.y <= self.height - b.rect.h)
        {
            return Err(invalid("invalid sprite layout size"));
        }
        let mut out = SpriteLayout {
            frame: self,
            size,
            scale,
            content: URect::default(),
            pivot: DVec2::ZERO,
        };
        out.content = if let Some(l) = &self.layout {
            out.inset(&l.content)
        } else {
            let (near, far) = out.borders();
            URect {
                min: near * scale,
                max: (size - far) * scale,
            }
        };
        out.pivot = out.point(&self.pivot);
        Ok(out)
    }
}
impl SpriteLayout<'_> {
    pub(super) fn borders(&self) -> (UVec2, UVec2) {
        self.frame
            .nine_slice
            .as_ref()
            .map_or((UVec2::ZERO, UVec2::ZERO), |s: &NineSlice| {
                (UVec2::new(s.left, s.top), UVec2::new(s.right, s.bottom))
            })
    }
    pub(super) fn source(&self) -> UVec2 {
        UVec2::new(self.frame.width, self.frame.height)
    }
    pub(super) fn repeats(&self) -> [bool; 2] {
        self.frame.layout.as_ref().map_or([false; 2], |l| {
            [
                l.horizontal == Some(Mode::Repeat),
                l.vertical == Some(Mode::Repeat),
            ]
        })
    }
    fn inset(&self, r: &Rect) -> URect {
        let min = UVec2::new(r.x, r.y);
        URect {
            min: min * self.scale,
            max: (self.size - (self.source() - UVec2::new(r.w, r.h)) + min) * self.scale,
        }
    }
    fn point(&self, p: &Point) -> DVec2 {
        let (near, far) = self.borders();
        let mut v = DVec2::new(p.x, p.y);
        for i in 0..2 {
            let start = near[i] as f64;
            let end = (self.source()[i] - far[i]) as f64;
            if v[i] >= end {
                v[i] += self.size[i] as f64 - self.source()[i] as f64
            } else if v[i] > start {
                let offset =
                    (v[i] - start) * (self.size[i] - near[i] - far[i]) as f64 / (end - start);
                v[i] = start
                    + if v[i].fract() == 0.5 {
                        offset.floor() + 0.5
                    } else {
                        offset.round()
                    };
            }
        }
        v * self.scale as f64
    }
    /// Named attachment after resizing.
    pub fn socket(&self, name: &str) -> Option<DVec2> {
        self.frame.sockets.get(name).map(|p| self.point(p))
    }
    /// Physical contact bounds, including gameplay roles.
    pub fn hitboxes(&self) -> impl Iterator<Item = (&HitboxKind, URect)> {
        self.frame
            .hitboxes
            .iter()
            .map(|b| (&b.kind, self.inset(&b.rect)))
    }
    /// Stable half-open pointer region, restricted to the same local scroll clip as drawing.
    pub fn contains(&self, p: UVec2, clip: URect) -> bool {
        let hit = self
            .hitboxes()
            .find(|(kind, _)| matches!(kind, HitboxKind::Hit))
            .map_or(
                URect {
                    min: UVec2::ZERO,
                    max: self.size * self.scale,
                },
                |(_, r)| r,
            );
        p.cmpge(hit.min.max(clip.min)).all() && p.cmplt(hit.max.min(clip.max)).all()
    }
    /// Source, physical destination and tile extent in painter order.
    pub fn patches(&self) -> impl Iterator<Item = (URect, URect, UVec2)> {
        let (near, far) = self.borders();
        let source = self.source();
        let repeat = self.repeats();
        (0..9).filter_map(move |i| {
            let mut src = URect::default();
            let mut dst = URect::default();
            let mut tile = UVec2::ZERO;
            for (axis, index) in [i % 3, i / 3].into_iter().enumerate() {
                let bands = |n: u32| [0, near[axis], n - far[axis], n];
                let a = bands(source[axis]);
                let b = bands(self.size[axis]);
                if a[index] == a[index + 1] {
                    return None;
                }
                src.min[axis] = a[index];
                src.max[axis] = a[index + 1];
                dst.min[axis] = b[index] * self.scale;
                dst.max[axis] = b[index + 1] * self.scale;
                tile[axis] = if repeat[axis] {
                    (a[index + 1] - a[index]) * self.scale
                } else {
                    dst.max[axis] - dst.min[axis]
                };
            }
            Some((src, dst, tile))
        })
    }
}
