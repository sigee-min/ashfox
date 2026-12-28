//! Native projection of the bitmap contract in spec/bitmap.ts. Coordinates are logical pixels.
use super::{Rect, Result, invalid, present};
use serde::Deserialize;
use std::collections::BTreeMap;
use unicode_normalization::{IsNormalized, UnicodeNormalization, is_nfc_quick};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bearing {
    x: u32,
    y: i32,
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Glyph {
    scalar: u32,
    advance: u32,
    #[serde(default, deserialize_with = "present")]
    bearing: Option<Bearing>,
    #[serde(default, deserialize_with = "present")]
    rect: Option<Rect>,
    #[serde(default, deserialize_with = "present")]
    page: Option<usize>,
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    left: u32,
    right: u32,
    adjust: i32,
}

/// Nearest-filtered subset of a baked bitmap face.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Face {
    units: String,
    filter: String,
    padding: u32,
    /// Logical baseline from the top.
    pub baseline: u32,
    /// Height above baseline.
    pub ascent: u32,
    /// Height below baseline.
    pub descent: u32,
    /// Distance between successive baselines.
    pub line_advance: u32,
    /// Manifest-relative page paths in producer order.
    pub pages: Vec<String>,
    glyphs: Vec<Glyph>,
    kerning: Vec<Pair>,
}
/// One visible source rectangle, in painter order.
#[derive(Debug)]
pub struct Ink<'a> {
    /// Page path.
    pub page: &'a str,
    /// Page pixels, excluding extrusion.
    pub source: &'a Rect,
    /// Left edge.
    pub x: i64,
    /// Top edge.
    pub y: i64,
}
/// Reuse the measured run for drawing.
#[derive(Debug)]
pub struct BitmapRun<'a> {
    /// Longest line, including spaces.
    pub width: i64,
    /// Line box through the last descent.
    pub height: i64,
    /// Visible rectangles in text order.
    pub ink: Vec<Ink<'a>>,
}
impl Face {
    pub(super) fn validate(&mut self, sizes: &BTreeMap<String, (u32, u32)>) -> Result<()> {
        if self.units != "px"
            || self.filter != "nearest"
            || self.padding != 2
            || self.baseline == 0
            || self.ascent != self.baseline
            || u64::from(self.line_advance) < u64::from(self.baseline) + u64::from(self.descent)
        {
            return Err(invalid("font metrics"));
        }
        self.glyphs.sort_unstable_by_key(|g| g.scalar);
        let mut prev = None;
        for g in &self.glyphs {
            if prev == Some(g.scalar) || char::from_u32(g.scalar).is_none() || g.advance == 0 {
                return Err(invalid("glyph scalar or advance"));
            }
            prev = Some(g.scalar);
            match (&g.rect, &g.bearing, g.page) {
                (None, None, None) => {}
                (Some(r), Some(b), Some(i)) => {
                    let &(w, h) = self
                        .pages
                        .get(i)
                        .and_then(|s| sizes.get(s))
                        .ok_or_else(|| invalid("glyph page"))?;
                    let y = i64::from(self.baseline) - i64::from(b.y);
                    if !r.fits(w, h, self.padding)
                        || y < 0
                        || y + i64::from(r.h) > i64::from(self.baseline) + i64::from(self.descent)
                    {
                        return Err(invalid("glyph bounds"));
                    }
                }
                _ => return Err(invalid("glyph rectangle")),
            }
        }
        self.kerning.sort_unstable_by_key(|k| (k.left, k.right));
        if self.kerning.iter().any(|k| {
            k.adjust != -1 || self.glyph(k.left).is_none() || self.glyph(k.right).is_none()
        }) {
            return Err(invalid("font kerning"));
        }
        Ok(())
    }
    fn glyph(&self, n: u32) -> Option<&Glyph> {
        self.glyphs
            .binary_search_by_key(&n, |g| g.scalar)
            .ok()
            .map(|i| &self.glyphs[i])
    }
    /// Normalize once. Already composed input borrows its original scalars.
    pub fn measure(&self, text: &str) -> Result<BitmapRun<'_>> {
        if is_nfc_quick(text.chars()) == IsNormalized::Yes {
            self.layout(text.chars())
        } else {
            self.layout(text.nfc())
        }
    }
    fn layout(&self, chars: impl Iterator<Item = char>) -> Result<BitmapRun<'_>> {
        let (mut pen, mut top, mut width, mut previous) = (0, 0, 0, None);
        let mut ink = Vec::new();
        for c in chars {
            if c == '\n' {
                pen = 0;
                top += i64::from(self.line_advance);
                previous = None;
                continue;
            }
            let scalar = c as u32;
            let g = self
                .glyph(scalar)
                .ok_or(super::AshfoxManifestError::MissingGlyph(scalar))?;
            if let Some(left) = previous
                && let Ok(i) = self
                    .kerning
                    .binary_search_by_key(&(left, scalar), |k| (k.left, k.right))
            {
                pen += i64::from(self.kerning[i].adjust);
            }
            if let (Some(source), Some(b), Some(i)) = (&g.rect, &g.bearing, g.page) {
                ink.push(Ink {
                    source,
                    page: self.pages.get(i).ok_or_else(|| invalid("glyph page"))?,
                    x: pen + i64::from(b.x),
                    y: top + i64::from(self.baseline) - i64::from(b.y),
                });
            }
            pen += i64::from(g.advance);
            width = width.max(pen);
            previous = Some(scalar);
        }
        Ok(BitmapRun {
            width,
            height: top + i64::from(self.baseline) + i64::from(self.descent),
            ink,
        })
    }
}
