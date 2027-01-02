use crate::{REGIONAL_INDEX_FILE, RegionalError, RegionalIndex, read_regional_index, sha256_hex};
use serde::Deserialize;
fn invalid(reason: impl Into<String>) -> RegionalError {
    RegionalError::Invalid(reason.into())
}
/// The small root of one published index.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionalDirectory {
    /// Immutable generation named by this root.
    pub generation: String,
    /// Physical splits of the logical index, in byte order.
    pub index_parts: Option<Vec<String>>,
    /// Size of each physical part except the last.
    pub part_bytes: Option<usize>,
    /// Contiguous, independently verified ranges of the JSONL stream.
    pub pages: Vec<IndexPage>,
}

/// One logical range. Catalog ordinals are half open, leaf bounds inclusive.
#[derive(Deserialize)]
pub struct IndexPage {
    /// Record family in this range.
    pub kind: String,
    /// First catalog ordinal, if this is a catalog page.
    pub first: Option<usize>,
    /// One past the last catalog ordinal.
    pub end: Option<usize>,
    /// Minimum x,z and maximum x,z for the authored leaves on this page.
    pub leaves: Option<[i32; 4]>,
    offset: usize,
    length: usize,
    sha256: String,
}

impl IndexPage {
    /// Logical bytes to seek, crossing physical parts if necessary.
    pub fn range(&self) -> std::ops::Range<usize> {
        self.offset..self.offset + self.length
    }
    /// Accept exactly this page from a range source or a coalesced read.
    pub fn verify<'a>(&self, bytes: &'a [u8]) -> Result<&'a str, RegionalError> {
        if bytes.len() != self.length {
            return Err(invalid("short regional page"));
        }
        verify_regional_bytes(bytes, &self.sha256, REGIONAL_INDEX_FILE)?;
        std::str::from_utf8(bytes).map_err(|e| invalid(e.to_string()))
    }
}

/// Fails unless `bytes` are those a `sha256:` reference of an index names.
pub fn verify_regional_bytes(bytes: &[u8], sha256: &str, label: &str) -> Result<(), RegionalError> {
    if !crate::index::records::file_digest(sha256) {
        return Err(invalid(format!("invalid digest for {label}")));
    }
    if sha256.strip_prefix("sha256:") == Some(sha256_hex(bytes).as_str()) {
        Ok(())
    } else {
        Err(RegionalError::Stale(format!(
            "{label} is not the bytes that its index names"
        )))
    }
}
impl RegionalDirectory {
    /// Open the range directory before requesting any root, model or tile.
    pub fn open_index(pointer: &[u8]) -> Result<RegionalDirectory, RegionalError> {
        let named: RegionalDirectory = serde_json::from_slice(pointer)?;
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        if named.generation.len() != 64 || !named.generation.bytes().all(hex) {
            return Err(invalid("current.json names no generation"));
        }
        let mut start = 0;
        for page in &named.pages {
            if page.offset != start || page.length == 0 {
                return Err(invalid("invalid regional page"));
            }
            start = start
                .checked_add(page.length)
                .ok_or_else(|| invalid("regional page overflow"))?;
        }
        let valid = match (&named.index_parts, named.part_bytes) {
            (None, None) => true,
            (Some(parts), Some(size)) if size > 0 => {
                parts.len() > 1 && parts.len() == start.div_ceil(size)
            }
            _ => false,
        };
        if !valid || named.pages.first().is_none_or(|p| p.kind != "metadata") {
            return Err(invalid("invalid regional index directory"));
        }
        Ok(named)
    }

    pub fn decode(&self, bytes: &[u8]) -> Result<RegionalIndex, RegionalError> {
        verify_regional_bytes(
            bytes,
            &format!("sha256:{}", self.generation),
            REGIONAL_INDEX_FILE,
        )?;
        for page in &self.pages {
            page.verify(
                bytes
                    .get(page.range())
                    .ok_or_else(|| invalid("short regional index"))?,
            )?;
        }
        if self.pages.last().map(|p| p.range().end) != Some(bytes.len()) {
            return Err(invalid("incomplete regional index"));
        }
        let text = std::str::from_utf8(bytes).map_err(|e| invalid(e.to_string()))?;
        read_regional_index(text)
    }
}
