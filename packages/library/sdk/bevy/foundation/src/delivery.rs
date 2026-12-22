//! Verified, generation-bound world delivery inventory (`delivery.json`) and bounded lease reader.
//!
//! Mirrors `packages/library/sdk/spec/worldDelivery.ts` (`ashfox-world-delivery` v1).
//! Validates closed records, world-relative paths, strict sorting, uniqueness, contiguous
//! non-overlapping part ranges, admission limits, and generation digests (without self-hashing)
//! before exposing any file or byte range. Separates active holders from in-flight waiters,
//! revokes retained bytes on final release, and keeps reload metadata durable.

use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, LoadContext};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::reflect::TypePath;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component as PathComponent, Path};
use std::sync::atomic::{AtomicBool, Ordering};
use thiserror::Error;

/// Canonical delivery manifest filename inside a world directory.
pub const WORLD_DELIVERY_FILE: &str = "delivery.json";
/// Canonical `delivery.json` format discriminator.
pub const WORLD_DELIVERY_FORMAT: &str = "ashfox-world-delivery";
/// Canonical `delivery.json` schema version.
pub const WORLD_DELIVERY_VERSION: u32 = 1;
/// Domain prefix separating world delivery generation digests from all other hashes.
pub const WORLD_DELIVERY_GENERATION_DOMAIN: &str = "ashfox-world-delivery:1\n";
/// Maximum byte length of a single unsplit file or multipart slice in hosted output (16 MiB).
pub const WORLD_PART_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum byte length of any physical file in hosted output including `delivery.json` (25 MiB Pages limit).
pub const WORLD_HOSTED_MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
/// Default out-of-order multipart staging window cap (32 MiB).
pub const WORLD_OOO_MAX_BYTES: u64 = 2 * WORLD_PART_MAX_BYTES;
/// Maximum physical file count in one world delivery directory including `delivery.json`.
pub const WORLD_DELIVERY_MAX_FILES: usize = 8192;
/// Maximum ordered parts allowed for one logical file.
pub const WORLD_DELIVERY_MAX_PARTS: usize = 1024;
/// Maximum logical file byte length (128 MiB).
pub const WORLD_DELIVERY_MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;

/// Physical representation layout declared by `delivery.json`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldDeliveryLayout {
    /// Portable CLI/game bundle layout: original logical files only, no parts.
    Portable,
    /// Hosted layout: oversized files as ordered parts only, small files as originals only.
    Hosted,
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_INIT: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// Zero-dependency FIPS 180-4 incremental SHA-256 hasher.
#[derive(Clone)]
pub struct Sha256Hasher {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_bytes: u64,
}

impl Default for Sha256Hasher {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256Hasher {
    /// Creates a new incremental SHA-256 hasher.
    pub const fn new() -> Self {
        Self {
            state: SHA256_INIT,
            block: [0u8; 64],
            block_len: 0,
            total_bytes: 0,
        }
    }

    fn compress(&mut self) {
        let mut w = [0u32; 64];
        for (slot, chunk) in w.iter_mut().zip(self.block.as_chunks::<4>().0) {
            *slot = u32::from_be_bytes(*chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, delta) in self.state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(delta);
        }
    }

    /// Absorbs additional bytes into the running digest.
    pub fn update(&mut self, mut bytes: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(bytes.len() as u64);
        while !bytes.is_empty() {
            let take = (64 - self.block_len).min(bytes.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&bytes[..take]);
            self.block_len += take;
            bytes = &bytes[take..];
            if self.block_len == 64 {
                self.compress();
                self.block_len = 0;
            }
        }
    }

    /// Finalizes the digest and returns lowercase 64-character hexadecimal text.
    pub fn finalize_hex(mut self) -> String {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;
        if self.block_len > 56 {
            self.block[self.block_len..64].fill(0);
            self.compress();
            self.block_len = 0;
        }
        self.block[self.block_len..56].fill(0);
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        self.compress();
        let mut out = String::with_capacity(64);
        for word in self.state {
            for byte in word.to_be_bytes() {
                use core::fmt::Write;
                let _ = write!(&mut out, "{byte:02x}");
            }
        }
        out
    }
}

/// Computes lowercase hex SHA-256 of a contiguous byte slice.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256Hasher::new();
    hasher.update(bytes);
    hasher.finalize_hex()
}

/// Fail-closed error returned by world delivery validation and lease operations.
#[derive(Debug, Error)]
pub enum WorldDeliveryError {
    /// Underlying filesystem or asset reader error.
    #[error("delivery I/O error: {0}")]
    Io(#[from] std::io::Error),
    /// Closed schema or JSON syntax error.
    #[error("delivery JSON error: {0}")]
    Json(#[from] serde_json::Error),
    /// Structural, path-safety, ordering, range, or coverage violation.
    #[error("delivery validation failed: {0}")]
    Validation(String),
    /// Manifest generation did not match the expected generation digest.
    #[error("stale world delivery generation: {actual} !== {expected}")]
    StaleGeneration {
        /// Expected generation digest.
        expected: String,
        /// Actual generation digest in `delivery.json`.
        actual: String,
    },
    /// Byte length or SHA-256 verification failed.
    #[error("delivery integrity mismatch: {0}")]
    Integrity(String),
    /// Byte or count admission budget exceeded.
    #[error("delivery budget exceeded: {0}")]
    BudgetExceeded(String),
    /// Caller cancelled an in-flight read or wait.
    #[error("delivery operation cancelled")]
    Cancelled,
    /// Requested logical path was absent from the validated inventory.
    #[error("unknown world delivery file: {0}")]
    NotFound(String),
}

/// Admission limits enforced before exposing delivery entries or buffering bytes.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorldDeliveryLimits {
    /// Maximum size of one unsplit file or one multipart slice.
    pub max_part_bytes: u64,
    /// Maximum total size of one logical file.
    pub max_file_bytes: u64,
    /// Maximum physical file count including `delivery.json`.
    pub max_files: usize,
    /// Maximum parts allowed in one multipart file.
    pub max_parts: usize,
    /// Maximum transient staging bytes buffered during multipart verification.
    pub max_staging_bytes: u64,
    /// Maximum retained bytes held across active leases simultaneously.
    pub max_retained_bytes: u64,
}

impl Default for WorldDeliveryLimits {
    fn default() -> Self {
        Self {
            max_part_bytes: WORLD_PART_MAX_BYTES,
            max_file_bytes: WORLD_DELIVERY_MAX_FILE_BYTES,
            max_files: WORLD_DELIVERY_MAX_FILES,
            max_parts: WORLD_DELIVERY_MAX_PARTS,
            max_staging_bytes: WORLD_OOO_MAX_BYTES,
            max_retained_bytes: WORLD_DELIVERY_MAX_FILE_BYTES,
        }
    }
}

/// Single ordered byte-range slice inside a multipart world file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorldDeliveryPartRecord {
    /// Zero-based sequential part index.
    pub index: u32,
    /// World-relative part path (`<logical>.part-NNN.bin`).
    pub path: String,
    /// Contiguous starting byte offset inside the logical file.
    pub offset: u64,
    /// Positive byte length of this slice (`<= max_part_bytes`).
    pub size: u64,
    /// Lowercase hex SHA-256 of this slice.
    pub sha256: String,
}

/// Single logical file record inside `delivery.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldDeliveryFileRecord {
    /// World-relative logical path.
    pub path: String,
    /// Media type (`type/subtype`).
    pub media_type: String,
    /// Complete logical byte length.
    pub size: u64,
    /// Lowercase hex SHA-256 of the complete logical file.
    pub sha256: String,
    /// Ordered bounded part ranges when split; absent when stored unsplit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parts: Option<Vec<WorldDeliveryPartRecord>>,
}

/// Validated `delivery.json` (`ashfox-world-delivery` v1) Bevy asset.
#[derive(Asset, TypePath, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorldDeliveryManifest {
    /// Envelope format discriminator (`"ashfox-world-delivery"`).
    pub format: String,
    /// Envelope schema version (`1`).
    pub version: u32,
    /// Physical representation layout (`"portable"` or `"hosted"`).
    pub layout: WorldDeliveryLayout,
    /// World export identifier.
    pub id: String,
    /// Generation digest derived from layout and entries without self-hashing.
    pub generation: String,
    /// Strictly sorted world-relative file records.
    pub files: Vec<WorldDeliveryFileRecord>,
}

#[derive(Serialize)]
struct CanonicalPart<'a> {
    index: u32,
    offset: u64,
    path: &'a str,
    sha256: &'a str,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalFile<'a> {
    media_type: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    parts: Option<Vec<CanonicalPart<'a>>>,
    path: &'a str,
    sha256: &'a str,
    size: u64,
}

#[derive(Serialize)]
struct CanonicalGeneration<'a> {
    files: Vec<CanonicalFile<'a>>,
    id: &'a str,
    layout: WorldDeliveryLayout,
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_media_type(s: &str) -> bool {
    let Some((kind, sub)) = s.split_once('/') else {
        return false;
    };
    !kind.is_empty()
        && !sub.is_empty()
        && !sub.contains('/')
        && kind
            .bytes()
            .chain(sub.bytes())
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$&^_.+-".contains(&b))
}

/// True when `rel` is a safe world-relative slash-separated path.
pub fn is_safe_world_delivery_path(rel: &str) -> bool {
    if rel.is_empty()
        || rel.starts_with('/')
        || rel.contains('\\')
        || rel.contains('?')
        || rel.contains('#')
        || rel.bytes().any(|b| b <= 0x1f || b == 0x7f)
    {
        return false;
    }
    if rel.len() >= 2 && rel.as_bytes()[0].is_ascii_alphabetic() && rel.as_bytes()[1] == b':' {
        return false;
    }
    rel.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// True when `rel` ends with `.part-NNN.bin` (3+ ASCII digits).
pub fn is_world_delivery_part_path(rel: &str) -> bool {
    let Some(stem) = rel.strip_suffix(".bin") else {
        return false;
    };
    let Some((_, digits)) = stem.rsplit_once(".part-") else {
        return false;
    };
    digits.len() >= 3 && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Canonical world-relative path for part `index` of `logical_path`.
pub fn world_delivery_part_path(logical_path: &str, index: u32) -> String {
    format!("{logical_path}.part-{index:03}.bin")
}

/// Computes the generation digest matching `worldDeliveryGenerationOf` in TypeScript.
pub fn compute_world_delivery_generation(
    id: &str,
    layout: WorldDeliveryLayout,
    files: &[WorldDeliveryFileRecord],
) -> Result<String, WorldDeliveryError> {
    let payload = CanonicalGeneration {
        files: files
            .iter()
            .map(|f| CanonicalFile {
                media_type: &f.media_type,
                parts: f.parts.as_ref().map(|ps| {
                    ps.iter()
                        .map(|p| CanonicalPart {
                            index: p.index,
                            offset: p.offset,
                            path: &p.path,
                            sha256: &p.sha256,
                            size: p.size,
                        })
                        .collect()
                }),
                path: &f.path,
                sha256: &f.sha256,
                size: f.size,
            })
            .collect(),
        id,
        layout,
    };
    let mut hasher = Sha256Hasher::new();
    hasher.update(WORLD_DELIVERY_GENERATION_DOMAIN.as_bytes());
    hasher.update(serde_json::to_string(&payload)?.as_bytes());
    hasher.update(b"\n");
    Ok(hasher.finalize_hex())
}

fn validate_limits(limits: &WorldDeliveryLimits) -> Result<(), WorldDeliveryError> {
    if limits.max_part_bytes == 0
        || limits.max_file_bytes == 0
        || limits.max_files < 2
        || limits.max_parts == 0
        || limits.max_staging_bytes == 0
        || limits.max_retained_bytes == 0
    {
        return Err(WorldDeliveryError::Validation(
            "invalid world delivery limits".into(),
        ));
    }
    Ok(())
}

fn validate_parts(
    entry: &WorldDeliveryFileRecord,
    parts: &[WorldDeliveryPartRecord],
    limits: &WorldDeliveryLimits,
    seen_physical: &mut HashSet<String>,
) -> Result<(), WorldDeliveryError> {
    if parts.is_empty() {
        return Err(WorldDeliveryError::Validation(format!(
            "{} has empty parts list",
            entry.path
        )));
    }
    if parts.len() > limits.max_parts {
        return Err(WorldDeliveryError::BudgetExceeded(format!(
            "{} has {} parts, max {}",
            entry.path,
            parts.len(),
            limits.max_parts
        )));
    }
    let mut offset = 0u64;
    for (i, part) in parts.iter().enumerate() {
        let expected_path = world_delivery_part_path(&entry.path, i as u32);
        if !is_safe_world_delivery_path(&part.path) || part.path != expected_path {
            return Err(WorldDeliveryError::Validation(format!(
                "{} part {i} invalid path '{}'",
                entry.path, part.path
            )));
        }
        let lower = part.path.to_ascii_lowercase();
        if !seen_physical.insert(lower) {
            return Err(WorldDeliveryError::Validation(format!(
                "{} duplicate part path '{}'",
                entry.path, part.path
            )));
        }
        if part.index as usize != i || part.offset != offset {
            return Err(WorldDeliveryError::Validation(format!(
                "{} part {i} range/order mismatch (index={}, offset={}, expected={offset})",
                entry.path, part.index, part.offset
            )));
        }
        if part.size == 0
            || part.size > limits.max_part_bytes
            || part.size > WORLD_HOSTED_MAX_FILE_BYTES
        {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "{} part {i} size {} exceeds cap {}",
                entry.path,
                part.size,
                limits.max_part_bytes.min(WORLD_HOSTED_MAX_FILE_BYTES)
            )));
        }
        if !is_sha256_hex(&part.sha256) {
            return Err(WorldDeliveryError::Validation(format!(
                "{} part {i} invalid sha256",
                entry.path
            )));
        }
        offset = offset.checked_add(part.size).ok_or_else(|| {
            WorldDeliveryError::Validation(format!("{} part size overflow", entry.path))
        })?;
    }
    if offset != entry.size {
        return Err(WorldDeliveryError::Validation(format!(
            "{} parts total {offset} !== {}",
            entry.path, entry.size
        )));
    }
    Ok(())
}

/// Parses and validates `delivery.json` bytes before exposing any record.
pub fn parse_world_delivery(
    bytes: &[u8],
    expected_id: Option<&str>,
    expected_layout: Option<WorldDeliveryLayout>,
    expected_generation: Option<&str>,
    limits: &WorldDeliveryLimits,
) -> Result<WorldDeliveryManifest, WorldDeliveryError> {
    validate_limits(limits)?;
    let manifest: WorldDeliveryManifest = serde_json::from_slice(bytes)?;
    if manifest.format != WORLD_DELIVERY_FORMAT || manifest.version != WORLD_DELIVERY_VERSION {
        return Err(WorldDeliveryError::Validation(format!(
            "unsupported envelope {}:{}",
            manifest.format, manifest.version
        )));
    }
    if let Some(layout) = expected_layout
        && manifest.layout != layout
    {
        return Err(WorldDeliveryError::Validation(format!(
            "unexpected delivery layout {:?}, expected {layout:?}",
            manifest.layout
        )));
    }
    if manifest.layout == WorldDeliveryLayout::Hosted
        && bytes.len() as u64 > WORLD_HOSTED_MAX_FILE_BYTES
    {
        return Err(WorldDeliveryError::BudgetExceeded(format!(
            "hosted delivery.json size {} exceeds Pages cap {}",
            bytes.len(),
            WORLD_HOSTED_MAX_FILE_BYTES
        )));
    }
    if manifest.id.is_empty() {
        return Err(WorldDeliveryError::Validation("empty delivery id".into()));
    }
    if let Some(id) = expected_id
        && manifest.id != id
    {
        return Err(WorldDeliveryError::Validation(format!(
            "unexpected delivery id '{}', expected '{id}'",
            manifest.id
        )));
    }
    if !is_sha256_hex(&manifest.generation) {
        return Err(WorldDeliveryError::Validation("invalid generation".into()));
    }
    if let Some(expected) = expected_generation
        && manifest.generation != expected
    {
        return Err(WorldDeliveryError::StaleGeneration {
            expected: expected.to_owned(),
            actual: manifest.generation,
        });
    }
    if manifest.files.is_empty() {
        return Err(WorldDeliveryError::Validation("empty files list".into()));
    }
    let mut seen_logical = HashSet::new();
    let mut seen_physical = HashSet::new();
    let mut prev_path: Option<&str> = None;
    let mut physical_count = 0usize;
    for entry in &manifest.files {
        if !is_safe_world_delivery_path(&entry.path)
            || entry.path.eq_ignore_ascii_case(WORLD_DELIVERY_FILE)
            || is_world_delivery_part_path(&entry.path)
        {
            return Err(WorldDeliveryError::Validation(format!(
                "unsafe or forbidden delivery path '{}'",
                entry.path
            )));
        }
        if prev_path.is_some_and(|p| p >= entry.path.as_str()) {
            return Err(WorldDeliveryError::Validation(format!(
                "paths not strictly sorted at '{}'",
                entry.path
            )));
        }
        prev_path = Some(entry.path.as_str());
        let lower = entry.path.to_ascii_lowercase();
        if !seen_logical.insert(lower.clone()) {
            return Err(WorldDeliveryError::Validation(format!(
                "duplicate logical path '{}'",
                entry.path
            )));
        }
        if !is_media_type(&entry.media_type) || !is_sha256_hex(&entry.sha256) {
            return Err(WorldDeliveryError::Validation(format!(
                "invalid mediaType or sha256 at '{}'",
                entry.path
            )));
        }
        if entry.size > limits.max_file_bytes {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "{} size {} exceeds max {}",
                entry.path, entry.size, limits.max_file_bytes
            )));
        }
        if let Some(parts) = entry.parts.as_deref() {
            if manifest.layout == WorldDeliveryLayout::Portable {
                return Err(WorldDeliveryError::Validation(format!(
                    "portable delivery cannot contain parts at '{}'",
                    entry.path
                )));
            }
            validate_parts(entry, parts, limits, &mut seen_physical)?;
            physical_count += parts.len();
        } else {
            if !seen_physical.insert(lower) {
                return Err(WorldDeliveryError::Validation(format!(
                    "duplicate physical path '{}'",
                    entry.path
                )));
            }
            if manifest.layout == WorldDeliveryLayout::Hosted {
                if entry.size > limits.max_part_bytes {
                    return Err(WorldDeliveryError::BudgetExceeded(format!(
                        "unsplit hosted {} size {} exceeds cap {}",
                        entry.path, entry.size, limits.max_part_bytes
                    )));
                }
                if entry.size > WORLD_HOSTED_MAX_FILE_BYTES {
                    return Err(WorldDeliveryError::BudgetExceeded(format!(
                        "hosted {} size {} exceeds Pages cap {}",
                        entry.path, entry.size, WORLD_HOSTED_MAX_FILE_BYTES
                    )));
                }
            }
            physical_count += 1;
        }
        if physical_count + 1 > limits.max_files {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "exceeds max file count {}",
                limits.max_files
            )));
        }
    }
    let computed =
        compute_world_delivery_generation(&manifest.id, manifest.layout, &manifest.files)?;
    if computed != manifest.generation {
        return Err(WorldDeliveryError::StaleGeneration {
            expected: computed,
            actual: manifest.generation,
        });
    }
    Ok(manifest)
}

/// Returns sorted world-relative physical file paths covered by `manifest` (excluding `delivery.json`).
pub fn world_delivery_physical_paths(manifest: &WorldDeliveryManifest) -> Vec<String> {
    let mut paths = Vec::new();
    for entry in &manifest.files {
        if let Some(parts) = &entry.parts {
            for part in parts {
                paths.push(part.path.clone());
            }
        } else {
            paths.push(entry.path.clone());
        }
    }
    paths.sort();
    paths
}

fn collect_relative_files(
    root: &Path,
    current: &Path,
    out: &mut Vec<String>,
) -> Result<(), WorldDeliveryError> {
    for item in fs::read_dir(current)? {
        let entry = item?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            return Err(WorldDeliveryError::Validation("symlink rejected".into()));
        }
        let path = entry.path();
        if file_type.is_dir() {
            collect_relative_files(root, &path, out)?;
        } else if file_type.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| WorldDeliveryError::Validation("path escape".into()))?;
            let mut segs = Vec::new();
            for comp in rel.components() {
                match comp {
                    PathComponent::Normal(s) => segs.push(
                        s.to_str()
                            .ok_or_else(|| WorldDeliveryError::Validation("non-UTF-8 path".into()))?
                            .to_owned(),
                    ),
                    _ => return Err(WorldDeliveryError::Validation("bad path component".into())),
                }
            }
            out.push(segs.join("/"));
        } else {
            return Err(WorldDeliveryError::Validation(
                "non-regular file rejected".into(),
            ));
        }
    }
    Ok(())
}

/// Verifies a world delivery directory on disk against `delivery.json` and reassembled digests.
pub fn verify_world_delivery_dir(
    root: &Path,
    expected_id: Option<&str>,
    expected_layout: Option<WorldDeliveryLayout>,
    expected_generation: Option<&str>,
    limits: &WorldDeliveryLimits,
) -> Result<WorldDeliveryManifest, WorldDeliveryError> {
    let manifest_path = root.join(WORLD_DELIVERY_FILE);
    if fs::symlink_metadata(&manifest_path)?
        .file_type()
        .is_symlink()
    {
        return Err(WorldDeliveryError::Validation(
            "delivery.json symlink rejected".into(),
        ));
    }
    let manifest_bytes = fs::read(&manifest_path)?;
    let manifest = parse_world_delivery(
        &manifest_bytes,
        expected_id,
        expected_layout,
        expected_generation,
        limits,
    )?;
    let mut actual = Vec::new();
    collect_relative_files(root, root, &mut actual)?;
    actual.sort();
    let mut expected = world_delivery_physical_paths(&manifest);
    expected.push(WORLD_DELIVERY_FILE.to_owned());
    expected.sort();
    if actual != expected {
        return Err(WorldDeliveryError::Validation(
            "delivery directory coverage mismatch".into(),
        ));
    }
    for entry in &manifest.files {
        let mut reader = |rel: &str| Ok(fs::read(root.join(rel))?);
        let _ = read_verified_entry_bytes(entry, &mut reader, limits, None)?;
    }
    let terrain_path = root.join(WORLD_TERRAIN_ARRAYS_FILE);
    if terrain_path.exists() {
        let raw = fs::read(&terrain_path)?;
        let desc = parse_terrain_arrays_descriptor(&raw, None)?;
        let by_path: HashMap<&str, &WorldDeliveryFileRecord> = manifest
            .files
            .iter()
            .map(|f| (f.path.as_str(), f))
            .collect();
        for slot in &desc.slots {
            let rec = by_path.get(slot.path.as_str()).ok_or_else(|| {
                WorldDeliveryError::Validation(format!(
                    "terrain array slot missing from delivery.json: {}",
                    slot.path
                ))
            })?;
            if rec.size != slot.size || rec.sha256 != slot.sha256 {
                return Err(WorldDeliveryError::Integrity(format!(
                    "terrain array slot mismatch: {}",
                    slot.path
                )));
            }
            let src_rec = by_path.get(slot.source_path.as_str()).ok_or_else(|| {
                WorldDeliveryError::Validation(format!(
                    "terrain array source missing from delivery.json: {}",
                    slot.source_path
                ))
            })?;
            if src_rec.sha256 != slot.source_sha256 {
                return Err(WorldDeliveryError::Integrity(format!(
                    "terrain array source mismatch: {}",
                    slot.source_path
                )));
            }
            let mut reader = |rel: &str| Ok(fs::read(root.join(rel))?);
            let (ktx, _) = read_verified_entry_bytes(rec, &mut reader, limits, None)?;
            validate_ktx2_header(&ktx, desc.tile_px, desc.layer_count, desc.mip_levels)?;
        }
    }
    Ok(manifest)
}

// --- Versioned KTX2 terrain array descriptor (`terrain-arrays.json`) ---

/// Canonical terrain arrays descriptor filename inside a world directory.
pub const WORLD_TERRAIN_ARRAYS_FILE: &str = "terrain-arrays.json";
/// Canonical `terrain-arrays.json` format discriminator.
pub const WORLD_TERRAIN_ARRAYS_FORMAT: &str = "ashfox-terrain-arrays";
/// Canonical `terrain-arrays.json` schema version.
pub const WORLD_TERRAIN_ARRAYS_VERSION: u32 = 1;
/// Pinned encoder version matching `package.json`.
pub const WORLD_TERRAIN_ARRAYS_ENCODER_ID: &str = "ktx2-encoder@0.6.0";
/// Domain prefix separating terrain array generation digests from other hashes.
pub const WORLD_TERRAIN_ARRAYS_GENERATION_DOMAIN: &str = "ashfox-terrain-arrays:1\n";
/// Canonical ordered terrain array slot identifiers.
pub const WORLD_TERRAIN_ARRAY_SLOTS: [&str; 3] = ["base", "mr", "normal"];

const KTX2_MAGIC: [u8; 12] = [
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
];

/// Terrain array channel slot identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerrainArraySlotId {
    /// sRGB albedo + alpha cutout array.
    Base,
    /// Linear AO / Roughness / Metallic / Height array.
    Mr,
    /// Linear tangent-space normal + basin potential array.
    Normal,
}

impl TerrainArraySlotId {
    /// Returns the canonical lowercase slot id string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Mr => "mr",
            Self::Normal => "normal",
        }
    }

    const fn expected_semantics(self) -> (bool, bool) {
        match self {
            Self::Base => (true, false),
            Self::Mr => (false, false),
            Self::Normal => (false, true),
        }
    }
}

/// Reproducible encoder profile stored in `terrain-arrays.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerrainArrayProfile {
    /// Codec identifier (`"uastc"`).
    pub codec: String,
    /// UASTC pack effort level (`0..=4`).
    pub uastc_level: u32,
    /// UASTC RDO quality scalar (`>= 0`).
    pub rdo_scalar: f64,
    /// Zstd supercompression level (`1..=22`).
    pub zstd_level: u32,
}

/// Single KTX2 array slot entry inside `terrain-arrays.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerrainArraySlotRecord {
    /// Canonical slot identifier.
    pub id: TerrainArraySlotId,
    /// World-relative KTX2 path.
    pub path: String,
    /// World-relative original PNG path (explicit downloads / verification only).
    pub source_path: String,
    /// SHA-256 of the source PNG bytes.
    pub source_sha256: String,
    /// Whether RGB channels use the sRGB transfer function.
    pub srgb: bool,
    /// Whether alpha channel carries data.
    pub has_alpha: bool,
    /// Whether mip generation renormalizes tangent-space normal vectors.
    pub normal_renorm: bool,
    /// Logical KTX2 byte length (`<= WORLD_DELIVERY_MAX_FILE_BYTES`).
    pub size: u64,
    /// Lowercase hex SHA-256 of the KTX2 bytes.
    pub sha256: String,
}

/// Validated `terrain-arrays.json` (`ashfox-terrain-arrays` v1) descriptor.
#[derive(Asset, TypePath, Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerrainArraysDescriptor {
    /// Format discriminator (`"ashfox-terrain-arrays"`).
    pub format: String,
    /// Schema version (`1`).
    pub version: u32,
    /// Exact pinned encoder id (`"ktx2-encoder@0.6.0"`).
    pub encoder: String,
    /// Encoder settings profile.
    pub profile: TerrainArrayProfile,
    /// Domain-separated generation digest (no self-hash).
    pub generation: String,
    /// Source atlas column count.
    pub source_cols: u32,
    /// Source atlas row count.
    pub source_rows: u32,
    /// Square tile edge length in pixels.
    pub tile_px: u32,
    /// Compact reachable layer count.
    pub layer_count: u32,
    /// Full mip pyramid level count.
    pub mip_levels: u32,
    /// Strictly sorted source slot index per compact array layer.
    pub layer_map: Vec<u32>,
    /// Strictly ordered `[base, mr, normal]` slot records.
    pub slots: Vec<TerrainArraySlotRecord>,
}

/// Validated KTX2 v2.0 header metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ktx2HeaderInfo {
    /// Square width in pixels.
    pub width: u32,
    /// Square height in pixels.
    pub height: u32,
    /// Array layer count.
    pub layer_count: u32,
    /// Mip level count.
    pub level_count: u32,
    /// Supercompression scheme (`0` none, `2` Zstd).
    pub supercompression: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalTerrainProfile<'a> {
    codec: &'a str,
    rdo_scalar: f64,
    uastc_level: u32,
    zstd_level: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalTerrainSlot<'a> {
    has_alpha: bool,
    id: TerrainArraySlotId,
    normal_renorm: bool,
    path: &'a str,
    sha256: &'a str,
    size: u64,
    source_path: &'a str,
    source_sha256: &'a str,
    srgb: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalTerrainGeneration<'a> {
    encoder: &'a str,
    layer_count: u32,
    layer_map: &'a [u32],
    mip_levels: u32,
    profile: CanonicalTerrainProfile<'a>,
    slots: Vec<CanonicalTerrainSlot<'a>>,
    source_cols: u32,
    source_rows: u32,
    tile_px: u32,
}

/// Computes the generation digest matching `terrainArraysGenerationPayload` in TypeScript.
pub fn compute_terrain_arrays_generation(
    desc: &TerrainArraysDescriptor,
) -> Result<String, WorldDeliveryError> {
    let payload = CanonicalTerrainGeneration {
        encoder: &desc.encoder,
        layer_count: desc.layer_count,
        layer_map: &desc.layer_map,
        mip_levels: desc.mip_levels,
        profile: CanonicalTerrainProfile {
            codec: &desc.profile.codec,
            rdo_scalar: desc.profile.rdo_scalar,
            uastc_level: desc.profile.uastc_level,
            zstd_level: desc.profile.zstd_level,
        },
        slots: desc
            .slots
            .iter()
            .map(|s| CanonicalTerrainSlot {
                has_alpha: s.has_alpha,
                id: s.id,
                normal_renorm: s.normal_renorm,
                path: &s.path,
                sha256: &s.sha256,
                size: s.size,
                source_path: &s.source_path,
                source_sha256: &s.source_sha256,
                srgb: s.srgb,
            })
            .collect(),
        source_cols: desc.source_cols,
        source_rows: desc.source_rows,
        tile_px: desc.tile_px,
    };
    let mut hasher = Sha256Hasher::new();
    hasher.update(WORLD_TERRAIN_ARRAYS_GENERATION_DOMAIN.as_bytes());
    let mut json = serde_json::to_string(&payload)?;
    // Match JavaScript `Number` formatting for integer-valued `rdoScalar` (e.g., `0` not `0.0`).
    if desc.profile.rdo_scalar.fract() == 0.0 {
        let with_dot = format!("\"rdoScalar\":{:.1}", desc.profile.rdo_scalar);
        let without_dot = format!("\"rdoScalar\":{}", desc.profile.rdo_scalar as i64);
        json = json.replace(&with_dot, &without_dot);
    }
    hasher.update(json.as_bytes());
    hasher.update(b"\n");
    Ok(hasher.finalize_hex())
}

/// Parses and validates `terrain-arrays.json` bytes fail-closed.
pub fn parse_terrain_arrays_descriptor(
    bytes: &[u8],
    expected_generation: Option<&str>,
) -> Result<TerrainArraysDescriptor, WorldDeliveryError> {
    let desc: TerrainArraysDescriptor = serde_json::from_slice(bytes)?;
    if desc.format != WORLD_TERRAIN_ARRAYS_FORMAT
        || desc.version != WORLD_TERRAIN_ARRAYS_VERSION
        || desc.encoder != WORLD_TERRAIN_ARRAYS_ENCODER_ID
    {
        return Err(WorldDeliveryError::Validation(format!(
            "unsupported terrain arrays descriptor {}:{} ({})",
            desc.format, desc.version, desc.encoder
        )));
    }
    if desc.profile.codec != "uastc"
        || desc.profile.uastc_level > 4
        || !desc.profile.rdo_scalar.is_finite()
        || desc.profile.rdo_scalar < 0.0
        || desc.profile.zstd_level == 0
        || desc.profile.zstd_level > 22
    {
        return Err(WorldDeliveryError::Validation(
            "invalid terrain array encoder profile".into(),
        ));
    }
    if !is_sha256_hex(&desc.generation) {
        return Err(WorldDeliveryError::Validation(
            "invalid terrain array generation digest".into(),
        ));
    }
    if let Some(expected) = expected_generation
        && desc.generation != expected
    {
        return Err(WorldDeliveryError::StaleGeneration {
            expected: expected.to_owned(),
            actual: desc.generation,
        });
    }
    let capacity = desc
        .source_cols
        .checked_mul(desc.source_rows)
        .filter(|&c| c > 0)
        .ok_or_else(|| WorldDeliveryError::Validation("invalid source atlas grid".into()))?;
    if desc.tile_px == 0 || desc.layer_count == 0 || desc.layer_count > capacity {
        return Err(WorldDeliveryError::Validation(
            "terrain array tile/layer bounds invalid".into(),
        ));
    }
    let expected_mips = desc.tile_px.ilog2() + 1;
    if desc.mip_levels != expected_mips {
        return Err(WorldDeliveryError::Validation(format!(
            "terrain array mipLevels {} !== expected {expected_mips}",
            desc.mip_levels
        )));
    }
    if desc.layer_map.len() != desc.layer_count as usize {
        return Err(WorldDeliveryError::Validation(
            "terrain array layerMap length mismatch".into(),
        ));
    }
    for (i, &slot) in desc.layer_map.iter().enumerate() {
        if slot >= capacity || (i > 0 && slot <= desc.layer_map[i - 1]) {
            return Err(WorldDeliveryError::Validation(format!(
                "invalid or unsorted terrain array layerMap[{i}] = {slot}"
            )));
        }
    }
    let expected_ids = [
        TerrainArraySlotId::Base,
        TerrainArraySlotId::Mr,
        TerrainArraySlotId::Normal,
    ];
    if desc.slots.len() != expected_ids.len() {
        return Err(WorldDeliveryError::Validation(
            "terrain array descriptor must contain base, mr, and normal slots".into(),
        ));
    }
    let mut seen_paths = HashSet::new();
    for (slot, expected_id) in desc.slots.iter().zip(expected_ids) {
        if slot.id != expected_id {
            return Err(WorldDeliveryError::Validation(format!(
                "terrain array slot order mismatch: got {}, expected {}",
                slot.id.as_str(),
                expected_id.as_str()
            )));
        }
        if !is_safe_world_delivery_path(&slot.path)
            || !slot.path.to_ascii_lowercase().ends_with(".ktx2")
            || !is_safe_world_delivery_path(&slot.source_path)
            || !slot.source_path.to_ascii_lowercase().ends_with(".png")
        {
            return Err(WorldDeliveryError::Validation(format!(
                "unsafe terrain array path: {}",
                slot.path
            )));
        }
        if !seen_paths.insert(slot.path.to_ascii_lowercase()) {
            return Err(WorldDeliveryError::Validation(format!(
                "duplicate terrain array path: {}",
                slot.path
            )));
        }
        if slot.size == 0 || slot.size > WORLD_DELIVERY_MAX_FILE_BYTES {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "terrain array {} size {} exceeds {} byte cap",
                slot.path, slot.size, WORLD_DELIVERY_MAX_FILE_BYTES
            )));
        }
        if !is_sha256_hex(&slot.sha256) || !is_sha256_hex(&slot.source_sha256) {
            return Err(WorldDeliveryError::Validation(format!(
                "invalid sha256 on terrain array slot {}",
                slot.id.as_str()
            )));
        }
        let (exp_srgb, exp_renorm) = expected_id.expected_semantics();
        if slot.srgb != exp_srgb || slot.normal_renorm != exp_renorm {
            return Err(WorldDeliveryError::Validation(format!(
                "invalid channel semantics on terrain array slot {}",
                slot.id.as_str()
            )));
        }
    }
    let computed = compute_terrain_arrays_generation(&desc)?;
    if computed != desc.generation {
        return Err(WorldDeliveryError::StaleGeneration {
            expected: computed,
            actual: desc.generation,
        });
    }
    Ok(desc)
}

/// Validates a KTX2 v2.0 header and level byte ranges against descriptor dimensions.
pub fn validate_ktx2_header(
    bytes: &[u8],
    expected_tile_px: u32,
    expected_layer_count: u32,
    expected_mip_levels: u32,
) -> Result<Ktx2HeaderInfo, WorldDeliveryError> {
    if bytes.len() < 80 {
        return Err(WorldDeliveryError::Validation(
            "truncated KTX2 header".into(),
        ));
    }
    if bytes[..12] != KTX2_MAGIC {
        return Err(WorldDeliveryError::Validation("invalid KTX2 magic".into()));
    }
    let read_u32 = |off: usize| {
        u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
    };
    let read_u64 = |off: usize| {
        u64::from_le_bytes([
            bytes[off],
            bytes[off + 1],
            bytes[off + 2],
            bytes[off + 3],
            bytes[off + 4],
            bytes[off + 5],
            bytes[off + 6],
            bytes[off + 7],
        ])
    };
    let width = read_u32(20);
    let height = read_u32(24);
    let depth = read_u32(28);
    let layer_count = read_u32(32);
    let face_count = read_u32(36);
    let level_count = read_u32(40);
    let supercompression = read_u32(44);
    if width != expected_tile_px
        || height != expected_tile_px
        || depth != 0
        || layer_count != expected_layer_count
        || face_count != 1
        || level_count != expected_mip_levels
    {
        return Err(WorldDeliveryError::Validation(format!(
            "KTX2 header mismatch: {width}x{height}x{layer_count} faces={face_count} levels={level_count}"
        )));
    }
    if supercompression != 0 && supercompression != 2 {
        return Err(WorldDeliveryError::Validation(format!(
            "unsupported KTX2 supercompression scheme: {supercompression}"
        )));
    }
    let index_end = 80usize
        .checked_add((level_count as usize).saturating_mul(24))
        .ok_or_else(|| WorldDeliveryError::Validation("KTX2 level index overflow".into()))?;
    if index_end > bytes.len() {
        return Err(WorldDeliveryError::Validation(
            "truncated KTX2 level index".into(),
        ));
    }
    for lv in 0..level_count as usize {
        let off = 80 + lv * 24;
        let byte_offset = read_u64(off);
        let byte_length = read_u64(off + 8);
        let end = byte_offset
            .checked_add(byte_length)
            .ok_or_else(|| WorldDeliveryError::Validation("KTX2 level range overflow".into()))?;
        if byte_length == 0 || end > bytes.len() as u64 {
            return Err(WorldDeliveryError::Validation(format!(
                "invalid KTX2 level[{lv}] range"
            )));
        }
    }
    Ok(Ktx2HeaderInfo {
        width,
        height,
        layer_count,
        level_count,
        supercompression,
    })
}

fn read_verified_entry_bytes(
    entry: &WorldDeliveryFileRecord,
    read_bytes: &mut impl FnMut(&str) -> Result<Vec<u8>, WorldDeliveryError>,
    limits: &WorldDeliveryLimits,
    cancelled: Option<&AtomicBool>,
) -> Result<(Vec<u8>, u64), WorldDeliveryError> {
    if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(WorldDeliveryError::Cancelled);
    }
    if let Some(parts) = &entry.parts {
        let mut out = Vec::with_capacity(entry.size as usize);
        let mut hasher = Sha256Hasher::new();
        let mut peak_staging = 0u64;
        for part in parts {
            if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Err(WorldDeliveryError::Cancelled);
            }
            if part.size > limits.max_staging_bytes {
                return Err(WorldDeliveryError::BudgetExceeded(format!(
                    "{}[{}] exceeds staging cap",
                    entry.path, part.index
                )));
            }
            let chunk = read_bytes(&part.path)?;
            if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
                return Err(WorldDeliveryError::Cancelled);
            }
            let chunk_len = chunk.len() as u64;
            peak_staging = peak_staging.max(chunk_len);
            if chunk_len != part.size || sha256_hex(&chunk) != part.sha256 {
                return Err(WorldDeliveryError::Integrity(format!(
                    "part mismatch at {}[{}]",
                    entry.path, part.index
                )));
            }
            hasher.update(&chunk);
            out.extend_from_slice(&chunk);
        }
        if out.len() as u64 != entry.size || hasher.finalize_hex() != entry.sha256 {
            return Err(WorldDeliveryError::Integrity(format!(
                "reassembled mismatch at {}",
                entry.path
            )));
        }
        return Ok((out, peak_staging));
    }
    let bytes = read_bytes(&entry.path)?;
    if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
        return Err(WorldDeliveryError::Cancelled);
    }
    let len = bytes.len() as u64;
    if len != entry.size || sha256_hex(&bytes) != entry.sha256 {
        return Err(WorldDeliveryError::Integrity(format!(
            "file mismatch at {}",
            entry.path
        )));
    }
    Ok((bytes, len))
}

/// Snapshot counters exposed by [`WorldDeliveryReader::stats`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WorldDeliveryStats {
    /// Total underlying byte-source read calls issued.
    pub fetch_calls: u64,
    /// Active open delivery handles.
    pub active_holders: usize,
    /// Active waiters registered on in-flight loads.
    pub active_waiters: usize,
    /// Active leased entry references across all holders.
    pub active_leases: usize,
    /// Distinct entries currently retained in memory.
    pub active_entries: usize,
    /// Peak transient staging bytes observed during multipart verification.
    pub peak_staging_bytes: u64,
    /// Peak retained bytes held simultaneously.
    pub peak_retained_bytes: u64,
    /// Total retained entries revoked upon final release.
    pub revoked_entries: u64,
}

struct RetainedEntry {
    bytes: Vec<u8>,
    holders: usize,
    waiters: usize,
}

/// Bounded, ref-counted delivery reader with separated holders and waiters.
///
/// Retains validated inventory metadata as a durable reload source while evicting
/// retained file bytes immediately when their final holder and waiter finish.
pub struct WorldDeliveryReader {
    manifest: WorldDeliveryManifest,
    by_path: HashMap<String, WorldDeliveryFileRecord>,
    limits: WorldDeliveryLimits,
    retained: HashMap<String, RetainedEntry>,
    active_holders: usize,
    active_waiters: usize,
    active_leases: usize,
    retained_bytes: u64,
    peak_retained_bytes: u64,
    peak_staging_bytes: u64,
    fetch_calls: u64,
    revoked_entries: u64,
}

impl WorldDeliveryReader {
    /// Creates a reader bound to a validated [`WorldDeliveryManifest`].
    pub fn new(manifest: WorldDeliveryManifest, limits: WorldDeliveryLimits) -> Self {
        let by_path = manifest
            .files
            .iter()
            .cloned()
            .map(|f| (f.path.clone(), f))
            .collect();
        Self {
            manifest,
            by_path,
            limits,
            retained: HashMap::new(),
            active_holders: 1,
            active_waiters: 0,
            active_leases: 0,
            retained_bytes: 0,
            peak_retained_bytes: 0,
            peak_staging_bytes: 0,
            fetch_calls: 0,
            revoked_entries: 0,
        }
    }

    /// Returns the validated manifest (durable reload source).
    pub fn manifest(&self) -> &WorldDeliveryManifest {
        &self.manifest
    }

    /// Returns a snapshot of reader metrics.
    pub fn stats(&self) -> WorldDeliveryStats {
        WorldDeliveryStats {
            fetch_calls: self.fetch_calls,
            active_holders: self.active_holders,
            active_waiters: self.active_waiters,
            active_leases: self.active_leases,
            active_entries: self.retained.len(),
            peak_staging_bytes: self.peak_staging_bytes,
            peak_retained_bytes: self.peak_retained_bytes,
            revoked_entries: self.revoked_entries,
        }
    }

    /// Registers an additional in-flight waiter on `logical_path`.
    pub fn begin_wait(&mut self, logical_path: &str) -> Result<String, WorldDeliveryError> {
        if !self.by_path.contains_key(logical_path) {
            return Err(WorldDeliveryError::NotFound(logical_path.to_owned()));
        }
        let slot = self
            .retained
            .entry(logical_path.to_owned())
            .or_insert_with(|| RetainedEntry {
                bytes: Vec::new(),
                holders: 0,
                waiters: 0,
            });
        slot.waiters += 1;
        self.active_waiters += 1;
        Ok(logical_path.to_owned())
    }

    /// Cancels a registered waiter without affecting other waiters or active holders.
    pub fn cancel_wait(&mut self, token: &str) {
        let mut evict = false;
        if let Some(slot) = self.retained.get_mut(token)
            && slot.waiters > 0
        {
            slot.waiters -= 1;
            self.active_waiters -= 1;
            evict = slot.holders == 0 && slot.waiters == 0;
        }
        if evict {
            self.evict_entry(token);
        }
    }

    /// Acquires a verified lease for `logical_path`, reading from `read_bytes` on cache miss.
    pub fn acquire_lease(
        &mut self,
        logical_path: &str,
        mut read_bytes: impl FnMut(&str) -> Result<Vec<u8>, WorldDeliveryError>,
        cancelled: Option<&AtomicBool>,
    ) -> Result<usize, WorldDeliveryError> {
        if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
            return Err(WorldDeliveryError::Cancelled);
        }
        let record = self
            .by_path
            .get(logical_path)
            .cloned()
            .ok_or_else(|| WorldDeliveryError::NotFound(logical_path.to_owned()))?;
        if let Some(slot) = self.retained.get_mut(logical_path)
            && !slot.bytes.is_empty()
        {
            slot.holders += 1;
            self.active_leases += 1;
            return Ok(slot.holders);
        }
        if self.retained_bytes.saturating_add(record.size) > self.limits.max_retained_bytes {
            return Err(WorldDeliveryError::BudgetExceeded(format!(
                "retained byte budget exceeded for {logical_path}"
            )));
        }
        let mut calls = 0u64;
        let mut metered = |rel: &str| {
            calls += 1;
            read_bytes(rel)
        };
        let (bytes, peak_staging) =
            read_verified_entry_bytes(&record, &mut metered, &self.limits, cancelled)?;
        self.fetch_calls += calls;
        self.peak_staging_bytes = self.peak_staging_bytes.max(peak_staging);
        self.retained_bytes = self.retained_bytes.saturating_add(bytes.len() as u64);
        self.peak_retained_bytes = self.peak_retained_bytes.max(self.retained_bytes);
        let slot = self
            .retained
            .entry(logical_path.to_owned())
            .or_insert_with(|| RetainedEntry {
                bytes: Vec::new(),
                holders: 0,
                waiters: 0,
            });
        slot.bytes = bytes;
        slot.holders += 1;
        self.active_leases += 1;
        Ok(slot.holders)
    }

    /// Borrows the verified retained bytes for an actively leased `logical_path`.
    pub fn leased_bytes(&self, logical_path: &str) -> Option<&[u8]> {
        self.retained
            .get(logical_path)
            .filter(|e| e.holders > 0)
            .map(|e| e.bytes.as_slice())
    }

    /// Releases one lease holder; revokes retained bytes immediately when holders and waiters hit zero.
    pub fn release_lease(&mut self, logical_path: &str) {
        let mut evict = false;
        if let Some(slot) = self.retained.get_mut(logical_path)
            && slot.holders > 0
        {
            slot.holders -= 1;
            self.active_leases -= 1;
            evict = slot.holders == 0 && slot.waiters == 0;
        }
        if evict {
            self.evict_entry(logical_path);
        }
    }

    /// Disposes all active leases held by the closing holder while keeping the manifest durable.
    pub fn dispose(&mut self) {
        if self.active_holders == 0 {
            return;
        }
        self.active_holders -= 1;
        let keys: Vec<String> = self.retained.keys().cloned().collect();
        for key in keys {
            self.evict_entry(&key);
        }
        self.active_leases = 0;
        self.active_waiters = 0;
    }

    fn evict_entry(&mut self, logical_path: &str) {
        if let Some(removed) = self.retained.remove(logical_path) {
            let len = removed.bytes.len() as u64;
            if len > 0 {
                self.retained_bytes = self.retained_bytes.saturating_sub(len);
                self.revoked_entries += 1;
            }
        }
    }
}

/// Custom async Bevy [`AssetLoader`] for `delivery.json` (`ashfox-world-delivery` v1).
///
/// Registers no bare `.json` extension so unrelated JSON assets are never captured.
#[derive(Default, TypePath)]
pub struct AshfoxWorldDeliveryLoader;

impl AssetLoader for AshfoxWorldDeliveryLoader {
    type Asset = WorldDeliveryManifest;
    type Settings = WorldDeliveryLimits;
    type Error = WorldDeliveryError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        settings: &Self::Settings,
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let owner = load_context.path();
        if owner.path().file_name().and_then(|n| n.to_str()) != Some(WORLD_DELIVERY_FILE) {
            return Err(WorldDeliveryError::Validation(format!(
                "AshfoxWorldDeliveryLoader only accepts '{WORLD_DELIVERY_FILE}', got '{}'",
                owner.path().display()
            )));
        }
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        parse_world_delivery(&bytes, None, None, None, settings)
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}
