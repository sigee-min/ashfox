//! Placement geometry is relative to the immutable authored model, including after eviction.
use super::edits::BlockPlacement;
use ashfox_bevy_foundation::{
    regional::{RegionalArchetype, RegionalBox, RegionalRevision},
    verify_regional_bytes,
};
use serde::Deserialize;
use std::collections::HashSet;

const LIVE_QUADS: &str = "live:quads";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Header {
    world: String,
    base_digest: String,
    generation: u64,
    base: u64,
    revision: u64,
    slot: usize,
    placement: String,
    command_id: String,
    bounds: RegionalBox,
    design: String,
    runs: Vec<Run>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Run {
    pub role: String,
    pub m: usize,
    pub p: usize,
    pub count: u32,
    pub removed: Vec<u32>,
    pub indices: u32,
    pub vertices: u32,
    pub layout: Vec<String>,
    #[serde(skip)]
    pub offset: usize,
}

pub(super) fn width(name: &str) -> Result<u32, String> {
    match name {
        "POSITION" | "NORMAL" => Ok(3),
        "TEXCOORD_0" | "TEXCOORD_1" => Ok(2),
        "TANGENT" | "COLOR_0" | "_POM_BOUNDS" | "_SKY_EDGE" | "_LIGHT_ST" | "JOINTS_0"
        | "WEIGHTS_0" => Ok(4),
        _ => Err("invalid live attribute".into()),
    }
}

impl Run {
    fn check(&mut self, bytes: &[u8], at: usize) -> Result<usize, String> {
        if !matches!(self.role.as_str(), "exterior" | "interior")
            || self.count == 0
            || !self.count.is_multiple_of(3)
            || !self.indices.is_multiple_of(6)
            || !self.removed.len().is_multiple_of(2)
            || self.layout.len() > 11
            || !self
                .layout
                .iter()
                .take(2)
                .map(String::as_str)
                .eq(["POSITION", "NORMAL"])
            || self.layout.iter().collect::<HashSet<_>>().len() != self.layout.len()
        {
            return Err("invalid live counts".into());
        }
        let mut end = 0;
        for pair in self.removed.chunks_exact(2) {
            let (start, len) = (pair[0], pair[1]);
            if start < end
                || len == 0
                || start % 3 != 0
                || len % 3 != 0
                || start.checked_add(len).is_none_or(|n| n > self.count)
            {
                return Err("invalid live removal".into());
            }
            end = start + len;
        }
        let stride = self
            .layout
            .iter()
            .try_fold(0, |n, s| width(s).map(|w| n + w))?;
        let count = self.vertices / stride;
        if !self.vertices.is_multiple_of(stride) || count > self.indices {
            return Err("invalid live stride".into());
        }
        self.offset = at;
        let middle = at + 4 * self.indices as usize;
        let next = middle + 4 * self.vertices as usize;
        if next > bytes.len()
            || bytes[at..middle]
                .chunks_exact(4)
                .any(|i| u32::from_le_bytes(i.try_into().unwrap()) >= count)
            || bytes[middle..next]
                .chunks_exact(4)
                .any(|v| !f32::from_le_bytes(v.try_into().unwrap()).is_finite())
        {
            return Err("invalid live vertex".into());
        }
        Ok(next)
    }
}

pub(super) struct LiveModel {
    pub bytes: Vec<u8>,
    #[cfg(feature = "render")]
    pub source: usize,
    #[cfg(feature = "render")]
    pub runs: Vec<Run>,
}

pub(super) fn take(
    entry: &mut BlockPlacement,
    original: &RegionalArchetype,
    ticket: &RegionalRevision,
) -> Result<LiveModel, String> {
    let file = entry.design.files.pop().ok_or("missing live geometry")?;
    let bytes = entry.files.pop().ok_or("missing live bytes")?;
    if file.role != LIVE_QUADS
        || file.path != format!("{LIVE_QUADS}/{}/{}", ticket.revision, entry.slot)
        || file.bytes != bytes.len() as u64
        || !bytes.len().is_multiple_of(4)
        || bytes.len() < 4
    {
        return Err("invalid live path".into());
    }
    verify_regional_bytes(&bytes, &file.sha256, &file.path).map_err(|e| e.to_string())?;
    let end = 4 + u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let header: Header = serde_json::from_slice(bytes.get(4..end).ok_or("short live header")?)
        .map_err(|e| e.to_string())?;
    if header.world != ticket.world
        || header.generation != ticket.generation
        || header.base_digest != ticket.base_digest
        || header.revision != ticket.revision
        || header.base.checked_add(1) != Some(ticket.revision)
        || header.slot != entry.slot
        || header.placement != entry.placement
        || header.command_id != entry.command_id
        || header.bounds != entry.design.bounds
        || header
            .bounds
            .min
            .iter()
            .zip(header.bounds.max)
            .any(|(&a, b)| !a.is_finite() || !b.is_finite() || a > b)
    {
        return Err("stale live geometry".into());
    }
    let hashes = original
        .files
        .iter()
        .map(|f| f.sha256.as_str())
        .collect::<Vec<_>>()
        .join(",");
    verify_regional_bytes(hashes.as_bytes(), &header.design, &file.path)
        .map_err(|e| e.to_string())?;
    let mut at = end.next_multiple_of(4);
    let mut keys = HashSet::new();
    let mut runs = header.runs;
    for run in &mut runs {
        if !keys.insert((run.role.clone(), run.m, run.p)) {
            return Err("repeated live mesh".into());
        }
        at = run.check(&bytes, at)?;
    }
    if at != bytes.len() {
        return Err("invalid live payload".into());
    }
    Ok(LiveModel {
        bytes,
        #[cfg(feature = "render")]
        source: entry.source,
        #[cfg(feature = "render")]
        runs,
    })
}
