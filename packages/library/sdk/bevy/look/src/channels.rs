//! Named model colour channels: the delivered layout, the tone law of `spec/channels.ts`, the
//! colours an actor carries, and the one packing of the instance tag of a model mesh.

use bevy::ecs::component::Component;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// Tone steps per channel. Entry 0 is a fixed texel; entry `1 + 5 * channel + tone` is painted.
pub const CHANNEL_TONES: usize = 5;

/// A `MeshTag` with this bit holds in its low byte how far a roof shelters the mesh, 255 for
/// wholly; the wet material keeps that much of the weather off it.
pub const ASHFOX_SHELTER_TAG: u32 = 1 << 31;

/// The instance tag of a model mesh. Bit 31 marks it, bits 0-7 hold the shelter, bits 8-19 the
/// expression state and bits 20-30 the colour row. A crowd member has no row, and its state
/// index takes bits 8-30.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct AshfoxTag(pub u32);

impl AshfoxTag {
    /// Expression states one world can hold.
    pub const STATES: u32 = 1 << 12;
    /// Colour rows one model can hold, the default row among them.
    pub const ROWS: u32 = 1 << 11;

    /// The same tag under another roof.
    pub fn sheltered(self, shelter: u8) -> Self {
        Self(self.0 & !0xff | ASHFOX_SHELTER_TAG | u32::from(shelter))
    }
    /// The same tag reading expression state `state`.
    pub fn painted(self, state: u32) -> Self {
        Self(self.0 & !0x000f_ff00 | ASHFOX_SHELTER_TAG | (state % Self::STATES) << 8)
    }
    /// The same tag reading colour row `row`.
    pub fn coloured(self, row: u32) -> Self {
        Self(self.0 & !0x7ff0_0000 | ASHFOX_SHELTER_TAG | (row % Self::ROWS) << 20)
    }
    /// A crowd member reading state `state`.
    pub fn crowd(state: u32, shelter: u8) -> Self {
        Self(ASHFOX_SHELTER_TAG | state << 8 | u32::from(shelter))
    }
}

/// One named channel: its authored shadow to light steps, the middle one the default.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ColorChannel {
    /// The palette role that declared it.
    pub name: String,
    /// Five steps, `#rrggbb` in the file.
    #[serde(deserialize_with = "tones")]
    pub tones: [[u8; 3]; CHANNEL_TONES],
}

/// The channels of one exported model.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ChannelLayout {
    /// Hash of the channel list.
    pub revision: String,
    /// In name order; the order gives the entry ids.
    pub channels: Vec<ColorChannel>,
}

impl ChannelLayout {
    /// The `#rrggbb` colours of one row, entry 0 left black, with `values` in place of defaults.
    pub fn row(&self, values: &BTreeMap<String, [u8; 3]>) -> Vec<u8> {
        let mut out = vec![0, 0, 0, 255];
        for channel in &self.channels {
            let tones = values
                .get(&channel.name)
                .map_or(channel.tones, |&to| recolor(channel.tones, to));
            out.extend(tones.iter().flat_map(|&[r, g, b]| [r, g, b, 255]));
        }
        out
    }
}

/// Why a colour update was refused. Nothing changes then.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ChannelError {
    /// No attached piece has the channel.
    #[error("no colour channel is named {0}")]
    Unknown(String),
    /// One update names a channel twice.
    #[error("colour channel {0} is named twice")]
    Duplicate(String),
    /// The value is not `#rrggbb`.
    #[error("{0} is not a #rrggbb colour")]
    Value(String),
}

/// The colours of one actor. It appears on the outermost model root once a mesh with channels
/// is there, and reaches every attached piece that has a name, also one attached later.
#[derive(Component, Debug, Default)]
pub struct AshfoxColors {
    pub(crate) layouts: Vec<Arc<ChannelLayout>>,
    pub(crate) values: BTreeMap<String, [u8; 3]>,
}

impl AshfoxColors {
    /// The channel names of the model and its attached pieces.
    pub fn names(&self) -> BTreeSet<&str> {
        self.layouts
            .iter()
            .flat_map(|l| l.channels.iter().map(|c| c.name.as_str()))
            .collect()
    }
    /// Sets channels to `#rrggbb` values. The whole update is checked first.
    pub fn set(&mut self, update: &[(&str, &str)]) -> Result<(), ChannelError> {
        let names = self.names();
        let mut next = BTreeMap::new();
        for &(name, value) in update {
            if !names.contains(name) {
                return Err(ChannelError::Unknown(name.into()));
            }
            let value = parse(value).ok_or_else(|| ChannelError::Value(value.into()))?;
            if next.insert(name.to_owned(), value).is_some() {
                return Err(ChannelError::Duplicate(name.into()));
            }
        }
        self.values.extend(next);
        Ok(())
    }
    /// Back to the authored colours.
    pub fn reset(&mut self) {
        self.values.clear();
    }
}

fn parse(hex: &str) -> Option<[u8; 3]> {
    let digits = hex.strip_prefix('#')?;
    if digits.len() != 6 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let value = u32::from_str_radix(digits, 16).ok()?;
    Some([(value >> 16) as u8, (value >> 8) as u8, value as u8])
}

fn tones<'de, D: serde::Deserializer<'de>>(from: D) -> Result<[[u8; 3]; CHANNEL_TONES], D::Error> {
    let hexes = <[String; CHANNEL_TONES] as serde::Deserialize>::deserialize(from)?;
    let mut out = [[0; 3]; CHANNEL_TONES];
    for (tone, hex) in out.iter_mut().zip(&hexes) {
        *tone = parse(hex)
            .ok_or_else(|| serde::de::Error::custom(format!("{hex} is not a #rrggbb colour")))?;
    }
    Ok(out)
}

// Below this OKLCH chroma a hue carries no meaning.
const NEUTRAL: f64 = 0.02;

#[derive(Clone, Copy)]
struct Oklch {
    l: f64,
    c: f64,
    h: f64,
}

fn oklch(rgb: [u8; 3]) -> Oklch {
    let [r, g, b] = rgb.map(|v| {
        let c = f64::from(v) / 255.0;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    });
    let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
    let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
    let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
    let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    let bv = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    let c = a.hypot(bv);
    Oklch {
        l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
        c,
        h: if c < 1e-6 {
            0.0
        } else {
            (bv.atan2(a).to_degrees() + 360.0) % 360.0
        },
    }
}

/// Chroma is reduced until the colour fits sRGB; lightness and hue stay.
fn srgb(Oklch { l, c, h }: Oklch) -> [u8; 3] {
    let light = l.clamp(0.0, 1.0);
    let linear = |c: f64| {
        let (a, b) = (c * h.to_radians().cos(), c * h.to_radians().sin());
        let l = (light + 0.3963377774 * a + 0.2158037573 * b).powi(3);
        let m = (light - 0.1055613458 * a - 0.0638541728 * b).powi(3);
        let s = (light - 0.0894841775 * a - 1.291485548 * b).powi(3);
        [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ]
    };
    let fits = |c: f64| linear(c).iter().all(|v| (-1e-4..=1.0001).contains(v));
    let (mut low, mut high) = (0.0, c.max(0.0));
    if fits(high) {
        low = high;
    } else {
        for _ in 0..14 {
            let mid = (low + high) * 0.5;
            if fits(mid) {
                low = mid;
            } else {
                high = mid;
            }
        }
    }
    linear(low).map(|v| {
        let v = v.clamp(0.0, 1.0);
        let s = if v <= 0.0031308 {
            v * 12.92
        } else {
            1.055 * v.powf(1.0 / 2.4) - 0.055
        };
        (s * 255.0).round() as u8
    })
}

/// The five steps of a channel for another colour. The default keeps its authored steps.
pub fn recolor(authored: [[u8; 3]; CHANNEL_TONES], to: [u8; 3]) -> [[u8; 3]; CHANNEL_TONES] {
    if to == authored[2] {
        return authored;
    }
    let (base, next) = (oklch(authored[2]), oklch(to));
    std::array::from_fn(|step| {
        if step == 2 {
            return to;
        }
        let tone = oklch(authored[step]);
        let l = if tone.l < base.l {
            next.l * (tone.l / base.l)
        } else {
            let room = if base.l == 1.0 { 1.0 } else { 1.0 - base.l };
            next.l + (1.0 - next.l) * (tone.l - base.l) / room
        };
        // A neutral default carries its tints as added chroma; a neutral colour stays neutral.
        let c = if next.c < NEUTRAL {
            next.c
        } else if base.c < NEUTRAL {
            (next.c + tone.c - base.c).max(0.0)
        } else {
            next.c * tone.c / base.c
        };
        let turn = if tone.c < NEUTRAL || base.c < NEUTRAL {
            0.0
        } else {
            tone.h - base.h
        };
        srgb(Oklch {
            l,
            c,
            h: (next.h + turn + 360.0) % 360.0,
        })
    })
}
