use super::records::{
    REGIONAL_PACK_BYTES, RegionalError, RegionalFileRef, RegionalRange, RegionalTileRecord,
    TileKey, check_path, fail, file_digest,
};
use std::collections::HashSet;

pub(super) fn check_tile(tile: &RegionalTileRecord) -> Result<(), RegionalError> {
    if !tile.deck_indices.is_multiple_of(6)
        || tile.deck_indices > tile.closing.east.first
        || tile.level > 0 && tile.deck_indices != 0
    {
        return fail("invalid bridge deck range");
    }
    let error = tile.way_edge_error_blocks;
    if error < -1
        || i64::from(error) > 1_i64 << tile.level.min(31)
        || (tile.children == 0 || tile.level == 0) && error != 0
    {
        return fail("invalid way edge error");
    }
    check_path(&tile.pack.path)?;
    if let Some(d) = &tile.voxels {
        d.check(true)?;
    }
    if tile.pack.parts.is_some()
        || !file_digest(&tile.pack.sha256)
        || tile.pack.bytes > REGIONAL_PACK_BYTES
    {
        return fail("oversized regional pack");
    }
    for (name, range) in &tile.sections {
        let end = range.offset.checked_add(range.length);
        if !file_digest(&range.sha256)
            || range.length == 0
            || end.is_none_or(|end| end > tile.pack.bytes)
        {
            return fail(format!("{}.{name} runs past its pack", tile.key()));
        }
    }
    Ok(())
}

pub(super) fn check_children<'a>(
    tile: &RegionalTileRecord,
    get: impl Fn(TileKey) -> Option<&'a RegionalTileRecord>,
) -> Result<(), RegionalError> {
    let key = tile.key();
    for child in key.children(tile.children) {
        let Some(below) = get(child) else {
            return fail(format!("misses {child} under {key}"));
        };
        let error = below.way_edge_error_blocks;
        if tile.way_edge_error_blocks != -1 && (error == -1 || error > tile.way_edge_error_blocks) {
            return fail(format!("lost way refinement under {key}"));
        }
    }
    Ok(())
}

/// Containers of one regional world, as `REGIONAL_MAX_CONTAINERS` of the TypeScript spec.
const MAX_CONTAINERS: usize = 8192;

#[derive(Default)]
pub(super) struct Containers {
    seen: HashSet<String>,
    current: Option<RegionalFileRef>,
    end: u64,
}
impl Containers {
    pub(super) fn finish(&self) -> Result<(), RegionalError> {
        if self.current.as_ref().is_some_and(|f| f.bytes != self.end) {
            return fail("unclaimed regional bytes");
        }
        Ok(())
    }
    fn take<'a>(
        &mut self,
        file: &RegionalFileRef,
        ranges: impl Iterator<Item = &'a RegionalRange>,
    ) -> Result<(), RegionalError> {
        if self.current.as_ref() != Some(file) {
            self.finish()?;
            if self.seen.len() >= MAX_CONTAINERS || !self.seen.insert(file.path.clone()) {
                return fail("inconsistent regional container");
            }
            self.current = Some(file.clone());
            self.end = 0;
        }
        for r in ranges {
            if r.offset != self.end || r.length > file.bytes.saturating_sub(self.end) {
                return fail("invalid regional container range");
            }
            self.end += r.length;
        }
        Ok(())
    }
    pub(super) fn tile(&mut self, tile: &RegionalTileRecord) -> Result<(), RegionalError> {
        let order = [
            "mesh",
            "height",
            "nav",
            "sub",
            "spatial",
            "placements",
            "decoration",
            "gi",
            "ray",
        ];
        if !tile.sections.contains_key("mesh")
            || tile
                .sections
                .keys()
                .any(|name| !order.contains(&name.as_str()))
        {
            return fail("invalid regional sections");
        }
        self.take(
            &tile.pack,
            order.iter().filter_map(|name| tile.sections.get(*name)),
        )?;
        if let Some(d) = &tile.voxels {
            for pack in &d.packs {
                self.take(&pack.file, pack.ranges.iter())?;
            }
        }
        Ok(())
    }
}
